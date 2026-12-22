import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { z } from 'zod';
import { configSchema } from '../src/config.js';
import { ControlPlaneRuntime } from '../src/control/runtime.js';
import type { ControlPlaneEvent } from '../src/dashboard/live-execution.js';
import { ProjectDashboardReader } from '../src/dashboard/reader.js';
import { businessTaskSchema, decisionInterruptSchema, type BusinessSourceSelector, type BusinessTask, type DecisionDelivery, type DecisionInterrupt, type SbarDecisionBrief } from '../src/domain.js';
import type { DecisionChannelAdapter, DecisionChannelDeliveryResult, DecisionChannelTarget } from '../src/ports.js';
import { ControlPlaneStore } from '../src/storage/index.js';
import {
  coordinatorActionSchema,
  coordinatorGroupMessageMaxChars,
  coordinatorToolCallSchema,
  workerActionSchema,
  workerToolCallSchema,
  type ProjectAction,
} from '../src/tools.js';
import { CodexFake, FeishuFake, GitHubFake, issue } from './fakes.js';
import { testExecution } from './test-config.js';

function makeSbarBrief(
  category: SbarDecisionBrief['category'],
  observedPhenomenon: string,
  overrides: Partial<SbarDecisionBrief> = {},
): SbarDecisionBrief {
  return {
    category,
    situation: {
      observedPhenomenon,
      scenarioCues: [`Scenario for ${observedPhenomenon}`],
    },
    contrastiveRootCause: {
      scenario: `Evaluate ${observedPhenomenon}`,
      currentBehavior: 'Current workflow paused before mutation.',
      expectedBehavior: 'Apply confirmed option once owner decides.',
      divergence: `Human confirmation required for ${category}.`,
    },
    ibis: {
      issue: `Decide next step for: ${observedPhenomenon}`,
      positions: [
        {
          id: 'pos-a',
          label: 'Primary option',
          stance: 'Proceed with primary proposal.',
          supportingEvidence: ['Checked locally'],
        },
      ],
      unverifiedBoundaries: [],
      evidenceSnapshotAt: '2026-12-18T03:00:00Z',
    },
    ...overrides,
  };
}

class SpyDecisionChannel implements DecisionChannelAdapter {
  readonly delivered: string[] = [];
  readonly closed: string[] = [];
  private seq = 0;

  constructor(readonly channel = 'feishu_card') {}

  isEnabled(): boolean {
    return true;
  }

  async resolveTarget(): Promise<DecisionChannelTarget | null> {
    return { targetKey: 'chat:proj:gen:0' };
  }

  async deliver(decision: DecisionInterrupt): Promise<DecisionChannelDeliveryResult> {
    const seq = ++this.seq;
    this.delivered.push(decision.id);
    return { externalCardId: `card-${seq}`, externalMessageId: `msg-${seq}`, sequence: seq };
  }

  async closeDelivery(decision: DecisionInterrupt, _delivery: DecisionDelivery): Promise<void> {
    this.closed.push(decision.id);
  }
}

async function createToolsFixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agent-loop-dec-tools-')));
  const otherDir = await realpath(await mkdtemp(join(tmpdir(), 'agent-loop-dec-tools-other-')));
  const config = configSchema.parse({
    execution: testExecution,
    dataDir: root,
    feishu: { userOpenId: 'owner' },
    projects: [
      {
        id: 'app',
        name: 'App',
        directory: root,
        repositories: [{ name: 'example/app', criteria: { taskTypes: null, labelsAny: [] } }],
      },
      {
        id: 'other',
        name: 'Other',
        directory: otherDir,
        repositories: [],
      },
    ],
  });

  const codex = new CodexFake();
  const feishu = new FeishuFake();
  const github = new GitHubFake();
  const ports = { codex, feishu, github };
  let runtime = new ControlPlaneRuntime(config, ports, new ControlPlaneStore(root));
  const channel = new SpyDecisionChannel();
  runtime.registerDecisionChannel(channel);
  await runtime.projects.ensure();

  const coordinator = (project = 'app') => runtime.store.projects.project(project)!.coordinatorTaskId;
  const action = (act: ProjectAction, caller = coordinator()) => runtime.projectAction(caller, act);
  const receiveOwner = (id: string, text: string) => {
    runtime.store.mailbox.receive(coordinator(), {
      id,
      text,
      chatId: 'proj-chat',
      senderId: 'owner',
      chatType: 'group',
      attachments: [],
      createdAt: 100,
    }, 'user');
  };
  const dispatch = async (
    requestId: string,
    source?: BusinessSourceSelector,
    businessTaskId?: BusinessTask['id'],
  ) => z.object({ taskId: z.string(), businessTaskId: businessTaskSchema.shape.id }).parse(
    await action({
      action: 'dispatch',
      requestId,
      ...(source ? { source } : {}),
      ...(businessTaskId ? { businessTaskId } : {}),
      role: 'worker',
      prompt: `Run ${requestId}`,
      execution: testExecution.worker,
    }),
  );

  t.after(async () => {
    await runtime.close();
    await rm(root, { recursive: true, force: true });
    await rm(otherDir, { recursive: true, force: true });
  });

  return {
    root,
    config,
    channel,
    coordinator,
    action,
    receiveOwner,
    dispatch,
    get runtime() { return runtime; },
    async restart() {
      await runtime.close();
      runtime = new ControlPlaneRuntime(config, ports, new ControlPlaneStore(root));
      runtime.registerDecisionChannel(channel);
      await runtime.projects.ensure();
    },
  };
}

test('coordinator send_group_message enforces 1000-char guardrail while worker send_group_message remains unrestricted', async t => {
  const fx = await createToolsFixture(t);
  fx.receiveOwner('goal-1', 'Run task');
  const { taskId: workerId } = await fx.dispatch('d1', { kind: 'input', inputId: 'goal-1' });
  await fx.runtime.tick();

  const exactly1000 = 'a'.repeat(coordinatorGroupMessageMaxChars);
  const over1000 = 'a'.repeat(coordinatorGroupMessageMaxChars + 1);

  assert.equal(
    coordinatorToolCallSchema.safeParse({
      tool: 'send_group_message',
      arguments: { requestId: 'gm-ok', text: exactly1000 },
    }).success,
    true,
  );
  const rejected = coordinatorToolCallSchema.safeParse({
    tool: 'send_group_message',
    arguments: { requestId: 'gm-too-long', text: over1000 },
  });
  assert.equal(rejected.success, false);
  if (!rejected.success) {
    assert.match(rejected.error.issues[0]!.message, /request_decision/);
    assert.match(rejected.error.issues[0]!.message, /1000/);
  }

  // Worker schema & runtime accept >1000 chars.
  assert.equal(
    workerToolCallSchema.safeParse({
      tool: 'send_group_message',
      arguments: { requestId: 'worker-long', text: over1000 },
    }).success,
    true,
  );

  // Runtime rejects coordinator call > 1000 chars and accepts worker call > 1000 chars.
  await fx.runtime.projectAction(fx.coordinator(), { action: 'open_group', requestId: 'open-w1', taskId: workerId });
  await assert.rejects(
    () => fx.runtime.projectCall(fx.coordinator(), {
      tool: 'send_group_message',
      arguments: { requestId: 'coord-long', text: over1000 },
    }),
    /request_decision/,
  );

  await fx.runtime.projectCall(workerId, {
    tool: 'send_group_message',
    arguments: { requestId: 'worker-long-call', text: over1000 },
  });
});

test('request_decision & cancel_decision are coordinator-only, block archiving while open, and drive status sections', async t => {
  const fx = await createToolsFixture(t);
  const events: ControlPlaneEvent[] = [];
  const unsubscribe = fx.runtime.execution.subscribeControlEvents(event => events.push(event));
  t.after(unsubscribe);

  fx.receiveOwner('goal-a', 'Build feature A');
  fx.receiveOwner('goal-b', 'Build feature B');
  const wA = await fx.dispatch('disp-a', { kind: 'input', inputId: 'goal-a' });
  const wB = await fx.dispatch('disp-b', { kind: 'input', inputId: 'goal-b' });

  // Worker cannot parse or call request_decision / cancel_decision.
  assert.equal(workerActionSchema.safeParse({
    action: 'request_decision',
    requestId: 'w-req',
    businessTaskId: wA.businessTaskId,
    kind: 'question',
    title: 'Q',
    summary: 'S',
    recommendation: 'R',
  }).success, false);
  assert.equal(workerActionSchema.safeParse({
    action: 'cancel_decision',
    requestId: 'w-cancel',
    decisionId: 'dec-1',
    reason: 'No',
  }).success, false);
  await assert.rejects(
    () => fx.runtime.projects.action(wA.taskId, {
      action: 'request_decision',
      requestId: 'w-req-2',
      businessTaskId: wA.businessTaskId,
      kind: 'question',
      title: 'Q',
      summary: 'S',
      recommendation: 'R',
    }),
    z.ZodError,
  );

  // Coordinator creates decision via project_action(request_decision).
  const reqPayload: ProjectAction = {
    action: 'request_decision',
    requestId: 'dec-req-1',
    businessTaskId: wA.businessTaskId,
    kind: 'review',
    reviewStage: 'plan',
    title: 'Approve feature A plan',
    summary: 'Splits API handler and storage layer.',
    brief: makeSbarBrief('technical_plan', 'Splits API handler and storage layer.'),
    recommendation: 'Approve plan.',
    options: [{ id: 'approve', title: 'Approve' }, { id: 'rework', title: 'Rework' }],
    artifacts: ['tasks/coord/plan-a.md'],
  };
  const created = z.object({
    decision: decisionInterruptSchema,
    created: z.boolean(),
    supersededId: z.string().nullable(),
  }).parse(await fx.action(reqPayload));
  assert.equal(created.created, true);
  assert.equal(created.supersededId, null);

  await fx.runtime.decisions.drain();
  assert.deepEqual(fx.channel.delivered, [created.decision.id]);
  assert.ok(events.some(e => e.kind === 'decision_updated' && e.decisionId === created.decision.id));

  // Idempotent replay across restart returns same receipt without duplicate creation.
  await fx.restart();
  const replayed = z.object({
    decision: decisionInterruptSchema,
    created: z.boolean(),
    supersededId: z.string().nullable(),
  }).parse(await fx.action(reqPayload));
  assert.equal(replayed.decision.id, created.decision.id);

  // Archiving business task while decision is open MUST be rejected.
  const currentBt = fx.runtime.store.projects.getBusinessTask('app', wA.businessTaskId);
  await assert.rejects(
    () => fx.action({
      action: 'set_business_task_lifecycle',
      requestId: 'archive-blocked',
      businessTaskId: wA.businessTaskId,
      expectedVersion: currentBt.version,
      lifecycle: { kind: 'historical', outcome: 'delivered', summary: 'Should be blocked' },
    }),
    /open|resolve or cancel/i,
  );
  assert.equal(fx.runtime.store.projects.getBusinessTask('app', wA.businessTaskId).lifecycle.kind, 'active');

  // Foreign project coordinator cannot cancel app's decision.
  await assert.rejects(
    () => fx.action({
      action: 'cancel_decision',
      requestId: 'foreign-cancel',
      decisionId: created.decision.id,
      reason: 'Cross project attempt',
    }, fx.coordinator('other')),
    /not owned/,
  );

  // Status sections reflect openDecisionId, trustLevel, trustSource, and decisions; worker B cannot see A's decisions.
  const decStatus = z.object({
    open: z.array(decisionInterruptSchema),
    recent: z.array(decisionInterruptSchema),
    items: z.array(decisionInterruptSchema),
  }).parse(await fx.action({ action: 'status', section: 'decisions' }));
  assert.equal(decStatus.open.length, 1);
  assert.equal(decStatus.open[0]?.id, created.decision.id);

  const workerBDecStatus = z.object({
    open: z.array(decisionInterruptSchema),
    items: z.array(decisionInterruptSchema),
  }).parse(await fx.action({ action: 'status', section: 'decisions' }, wB.taskId));
  assert.equal(workerBDecStatus.open.length, 0);
  assert.equal(workerBDecStatus.items.length, 0);

  const btStatus = z.object({
    items: z.array(z.object({
      id: z.string(),
      trustLevel: z.string(),
      trustSource: z.string(),
      openDecisionId: z.string().nullable(),
    })),
  }).parse(await fx.action({ action: 'status', section: 'business_tasks' }));
  const rowA = btStatus.items.find(item => item.id === wA.businessTaskId)!;
  assert.equal(rowA.trustLevel, 'supervised');
  assert.equal(rowA.trustSource, 'project_default');
  assert.equal(rowA.openDecisionId, created.decision.id);

  const overview = z.object({
    businessTasks: z.array(z.object({
      id: z.string(),
      trustLevel: z.string(),
      trustSource: z.string(),
      openDecisionId: z.string().nullable(),
    })),
    openDecisions: z.array(decisionInterruptSchema),
  }).parse(await fx.action({ action: 'status', section: 'overview' }));
  assert.equal(overview.openDecisions.length, 1);
  assert.equal(overview.businessTasks.find(item => item.id === wA.businessTaskId)?.openDecisionId, created.decision.id);

  // Replace existing decision via replaceExisting: true -> supersedes old & closes channel.
  const replaced = z.object({
    decision: decisionInterruptSchema,
    supersededId: z.string().nullable(),
  }).parse(await fx.action({
    action: 'request_decision',
    requestId: 'dec-req-2',
    businessTaskId: wA.businessTaskId,
    kind: 'review',
    reviewStage: 'merge',
    title: 'Merge PR #20',
    summary: 'Ready to merge.',
    brief: makeSbarBrief('merge_gate', 'PR #20 checks completed and ready to merge.'),
    recommendation: 'Merge.',
    replaceExisting: true,
  }));
  await fx.runtime.decisions.drain();
  assert.equal(replaced.supersededId, created.decision.id);
  assert.ok(fx.channel.closed.includes(created.decision.id));

  // Cancel the replacement decision -> closes delivery and unblocks archiving.
  await fx.action({
    action: 'cancel_decision',
    requestId: 'dec-cancel-2',
    decisionId: replaced.decision.id,
    reason: 'Merged via CLI instead',
  });
  await fx.runtime.decisions.drain();
  assert.ok(fx.channel.closed.includes(replaced.decision.id));

  // Now archiving succeeds.
  const archived = z.object({ businessTask: businessTaskSchema }).parse(await fx.action({
    action: 'set_business_task_lifecycle',
    requestId: 'archive-ok',
    businessTaskId: wA.businessTaskId,
    expectedVersion: currentBt.version,
    lifecycle: { kind: 'historical', outcome: 'delivered', summary: 'Shipped cleanly' },
  }));
  assert.equal(archived.businessTask.lifecycle.kind, 'historical');
});

test('dispatch assigns initial trustLevel from project policy based on issue task type and source kind', async t => {
  const fx = await createToolsFixture(t);
  const bugIssue = issue(101, { id: 'iss-bug', repository: 'example/app', nativeType: 'Bug', labels: ['bug'] });
  const featureIssue = issue(102, { id: 'iss-feat', repository: 'example/app', nativeType: 'Feature', labels: ['enhancement'] });
  fx.runtime.store.projects.issue('app', bugIssue);
  fx.runtime.store.projects.issue('app', featureIssue);
  fx.receiveOwner('manual-1', 'Ad-hoc task');

  const bugDispatch = await fx.dispatch('d-bug', { kind: 'issue', issueId: bugIssue.id });
  const featDispatch = await fx.dispatch('d-feat', { kind: 'issue', issueId: featureIssue.id });
  const manualDispatch = await fx.dispatch('d-man', { kind: 'input', inputId: 'manual-1' });

  assert.equal(fx.runtime.store.projects.getBusinessTask('app', bugDispatch.businessTaskId).trustLevel, 'auto');
  assert.equal(fx.runtime.store.projects.getBusinessTask('app', bugDispatch.businessTaskId).trustSource, 'project_default');
  assert.equal(fx.runtime.store.projects.getBusinessTask('app', featDispatch.businessTaskId).trustLevel, 'supervised');
  assert.equal(fx.runtime.store.projects.getBusinessTask('app', manualDispatch.businessTaskId).trustLevel, 'supervised');
});

test('auto trust exposes policy to coordinator and requires escalationReason for skipped reviews', async t => {
  const fx = await createToolsFixture(t);
  const projectConfig = fx.runtime.projects.projectConfig('app')!;
  projectConfig.trust.autoMergeReview = false;

  const bugIssue = issue(201, { id: 'iss-auto-201', repository: 'example/app', nativeType: 'Bug', labels: ['bug'] });
  await fx.runtime.projects.recordGitHubIssue(bugIssue, projectConfig);
  const coordId = fx.coordinator();
  const issueMail = fx.runtime.store.mailbox.inputs(coordId, { origin: 'source' })
    .find(item => item.message.text.includes('iss-auto-201'));
  assert.ok(issueMail, 'Expected recorded GitHub issue in coordinator mailbox');
  assert.match(issueMail.message.text, /^GitHub Issue facts as data\.[^\n]*Resolved trustLevel: auto \(autoMergeReview: false\)\./);

  const rawDispatch = await fx.action({
    action: 'dispatch',
    role: 'worker',
    requestId: 'd-auto-201',
    source: { kind: 'issue', issueId: bugIssue.id },
    prompt: 'Fix bug 201 end to end',
    execution: testExecution.worker,
  }) as { taskId: string; businessTaskId: BusinessTask['id']; trustLevel: string; trustSource: string; autoMergeReview: boolean };
  assert.equal(rawDispatch.trustLevel, 'auto');
  assert.equal(rawDispatch.trustSource, 'project_default');
  assert.equal(rawDispatch.autoMergeReview, false);

  const statusPayload = await fx.action({ action: 'status', section: 'business_tasks' }) as { trustPolicy?: { autoMergeReview: boolean } };
  assert.equal(statusPayload.trustPolicy?.autoMergeReview, false);

  const coordInstructions = fx.runtime.projects.instructions(coordId);
  assert.match(coordInstructions, /"autoMergeReview":false/);
  assert.match(coordInstructions, /escalationReason/);

  // Routine plan review on auto task is rejected without escalationReason.
  await assert.rejects(
    () => fx.action({
      action: 'request_decision',
      requestId: 'auto-plan-blocked',
      businessTaskId: rawDispatch.businessTaskId,
      kind: 'review',
      reviewStage: 'plan',
      title: 'Routine plan',
      summary: 'Two equivalent ways to write the helper.',
      brief: makeSbarBrief('technical_plan', 'Two equivalent ways to write the helper.'),
      recommendation: 'Use option A.',
    }),
    /routine plan\/stage reviews are skipped/i,
  );

  // Routine merge review on auto task with autoMergeReview=false is rejected without escalationReason.
  await assert.rejects(
    () => fx.action({
      action: 'request_decision',
      requestId: 'auto-merge-blocked',
      businessTaskId: rawDispatch.businessTaskId,
      kind: 'review',
      reviewStage: 'merge',
      title: 'Routine merge',
      summary: 'All checks passed.',
      brief: makeSbarBrief('merge_gate', 'All checks passed.'),
      recommendation: 'Merge now.',
    }),
    /routine merge reviews are skipped/i,
  );

  // Explicit escalationReason is accepted as a first-class field without prefixing summary.
  const escalated = await fx.action({
    action: 'request_decision',
    requestId: 'auto-plan-escalated',
    businessTaskId: rawDispatch.businessTaskId,
    kind: 'review',
    reviewStage: 'plan',
    title: 'UI interaction change needed',
    summary: 'Requires confirming dialog copy.',
    brief: makeSbarBrief('scope_or_contract', 'Requires confirming dialog copy.'),
    recommendation: 'Assign to product owner.',
    escalationReason: '涉及产品定义与 UI 弹窗文案变更，需人工拍板',
  }) as { decision: DecisionInterrupt };
  assert.equal(escalated.decision.escalationReason, '涉及产品定义与 UI 弹窗文案变更，需人工拍板');
  assert.doesNotMatch(escalated.decision.summary, /自动档升级原因/);
  assert.equal(escalated.decision.summary, 'Requires confirming dialog copy.');

  // Questions on auto tasks remain allowed without escalationReason (using replaceExisting).
  const question = await fx.action({
    action: 'request_decision',
    requestId: 'auto-question-ok',
    businessTaskId: rawDispatch.businessTaskId,
    kind: 'question',
    title: 'Need target platform',
    summary: 'Should we run on Windows or Linux?',
    brief: makeSbarBrief('general', 'Should we run on Windows or Linux?'),
    recommendation: 'Windows',
    replaceExisting: true,
  }) as { decision: DecisionInterrupt };
  assert.equal(question.decision.kind, 'question');
  assert.equal(question.decision.escalationReason, null);
  assert.doesNotMatch(question.decision.summary, /自动档升级原因/);

  // Turning autoMergeReview back on allows merge review without escalationReason.
  projectConfig.trust.autoMergeReview = true;
  const mergeAllowed = await fx.action({
    action: 'request_decision',
    requestId: 'auto-merge-ok',
    businessTaskId: rawDispatch.businessTaskId,
    kind: 'review',
    reviewStage: 'merge',
    title: 'Merge review when enabled',
    summary: 'Ready to push.',
    brief: makeSbarBrief('merge_gate', 'Ready to push.'),
    recommendation: 'Approve.',
    replaceExisting: true,
  }) as { decision: DecisionInterrupt };
  assert.equal(mergeAllowed.decision.reviewStage, 'merge');

  // Trust update notification carries autoMergeReview and policyHint.
  projectConfig.trust.autoMergeReview = false;
  await fx.runtime.decisions.updateBusinessTaskTrust({
    businessTaskId: rawDispatch.businessTaskId,
    trustLevel: 'auto',
    channel: 'local_web',
    actorIdentity: 'local:owner',
  });
  const trustMail = fx.runtime.store.mailbox.inputs(coordId, { origin: 'source' }).at(-1);
  assert.match(trustMail?.message.text ?? '', /autoMergeReview: false/);
  assert.match(trustMail?.message.text ?? '', /policyHint:.*skip routine plan and merge reviews/i);

  // Supervised task continues to allow routine plan reviews without escalationReason.
  fx.receiveOwner('man-sup-1', 'Feature request');
  const supDispatch = await fx.dispatch('d-sup-1', { kind: 'input', inputId: 'man-sup-1' });
  const supPlan = await fx.action({
    action: 'request_decision',
    requestId: 'sup-plan-ok',
    businessTaskId: supDispatch.businessTaskId,
    kind: 'review',
    reviewStage: 'plan',
    title: 'Feature plan',
    summary: 'Proposed design.',
    brief: makeSbarBrief('technical_plan', 'Proposed design.'),
    recommendation: 'Approve.',
  }) as { decision: DecisionInterrupt };
  assert.equal(supPlan.decision.reviewStage, 'plan');
});

test('request_decision enforces mandatory SBAR brief, Cognitive Forcing invariants, and exports Zod JSON Schema', async t => {
  const fx = await createToolsFixture(t);
  fx.receiveOwner('goal-brief', 'Build feature brief');
  const w = await fx.dispatch('disp-brief', { kind: 'input', inputId: 'goal-brief' });

  // Synthesizes summary = brief.headline or situation.observedPhenomenon when summary is omitted.
  const created = z.object({
    decision: decisionInterruptSchema,
    created: z.boolean(),
  }).parse(await fx.action({
    action: 'request_decision',
    requestId: 'dec-brief-1',
    businessTaskId: w.businessTaskId,
    kind: 'review',
    reviewStage: 'plan',
    title: 'Approve structured brief',
    brief: makeSbarBrief('technical_plan', 'Introduce typed SBAR decision brief slots.', {
      facts: [{ label: 'Target', value: 'Phase 1', mono: true, tone: 'info' }],
      changes: [{ label: 'Storage', text: 'Persist SBAR fields in brief_json' }],
      verification: [{ label: 'Unit tests', status: 'pass', detail: '12/12 passed' }],
      risks: [{ kind: 'side_effect', text: 'Upgrades brief contract', severity: 'medium' }],
      audit: { codeSymbols: ['requestDecisionActionSchema'], testNames: ['decision-tools.test.ts'] },
      recommendedOptionId: 'opt-approve',
    }),
    recommendation: 'Approve recommended option.',
    options: [
      { id: 'opt-approve', title: 'Approve' },
      { id: 'opt-reject', title: 'Reject' },
    ],
  }));
  assert.equal(created.created, true);
  assert.equal(created.decision.summary, 'Introduce typed SBAR decision brief slots.');
  assert.equal(created.decision.brief?.situation?.observedPhenomenon, 'Introduce typed SBAR decision brief slots.');
  assert.equal(created.decision.brief?.recommendedOptionId, 'opt-approve');
  assert.equal(created.decision.escalationReason, null);

  // Rejects tool calls omitting brief or missing SBAR fields (situation / contrastiveRootCause / ibis) or invalid evidenceSnapshotAt.
  await assert.rejects(
    () => fx.runtime.projects.action(fx.coordinator(), {
      action: 'request_decision',
      requestId: 'dec-missing-brief',
      businessTaskId: w.businessTaskId,
      kind: 'question',
      title: 'Missing brief',
      summary: 'Legacy summary only',
      recommendation: 'Cannot proceed',
      replaceExisting: true,
    }),
    z.ZodError,
  );
  await assert.rejects(
    () => fx.runtime.projects.action(fx.coordinator(), {
      action: 'request_decision',
      requestId: 'dec-missing-sbar-fields',
      businessTaskId: w.businessTaskId,
      kind: 'question',
      title: 'Missing SBAR fields',
      brief: { category: 'general', headline: 'Legacy headline without SBAR' },
      recommendation: 'Cannot proceed',
      replaceExisting: true,
    }),
    z.ZodError,
  );
  await assert.rejects(
    () => fx.runtime.projects.action(fx.coordinator(), {
      action: 'request_decision',
      requestId: 'dec-bad-snapshot-ts',
      businessTaskId: w.businessTaskId,
      kind: 'question',
      title: 'Invalid snapshot date',
      brief: makeSbarBrief('general', 'Invalid date test', {
        ibis: {
          issue: 'Check snapshot validation',
          positions: [{ label: 'A', stance: 'S', supportingEvidence: ['E'] }],
          unverifiedBoundaries: [],
          evidenceSnapshotAt: 'not-a-valid-date',
        },
      }),
      recommendation: 'Reject',
      replaceExisting: true,
    }),
    z.ZodError,
  );

  // Rejects product_rule_conflict when < 2 IBIS positions, < 2 options, or option misses consequences.
  await assert.rejects(
    () => fx.action({
      action: 'request_decision',
      requestId: 'dec-prc-one-pos',
      businessTaskId: w.businessTaskId,
      kind: 'question',
      title: 'Product conflict 1 pos',
      brief: makeSbarBrief('product_rule_conflict', 'Conflicting judgment rule'),
      recommendation: 'Pick stance',
      options: [
        { id: 'opt-a', title: 'Option A', businessConsequence: 'Biz A', engineeringConsequence: 'Eng A' },
        { id: 'opt-b', title: 'Option B', businessConsequence: 'Biz B', engineeringConsequence: 'Eng B' },
      ],
      replaceExisting: true,
    }),
    z.ZodError,
  );
  await assert.rejects(
    () => fx.action({
      action: 'request_decision',
      requestId: 'dec-prc-one-opt',
      businessTaskId: w.businessTaskId,
      kind: 'question',
      title: 'Product conflict 1 opt',
      brief: makeSbarBrief('product_rule_conflict', 'Conflicting judgment rule', {
        ibis: {
          issue: 'AND vs OR',
          positions: [
            { id: 'p1', label: 'AND', stance: 'Keep AND', supportingEvidence: ['Current code'] },
            { id: 'p2', label: 'OR', stance: 'Switch OR', supportingEvidence: ['Issue spec'] },
          ],
          unverifiedBoundaries: [],
          evidenceSnapshotAt: 1_700_000_000_000,
        },
      }),
      recommendation: 'Pick option',
      options: [
        { id: 'opt-a', title: 'Option A', businessConsequence: 'Biz A', engineeringConsequence: 'Eng A' },
      ],
      replaceExisting: true,
    }),
    z.ZodError,
  );
  await assert.rejects(
    () => fx.action({
      action: 'request_decision',
      requestId: 'dec-prc-missing-conseq',
      businessTaskId: w.businessTaskId,
      kind: 'question',
      title: 'Product conflict missing consequences',
      brief: makeSbarBrief('product_rule_conflict', 'Conflicting judgment rule', {
        ibis: {
          issue: 'AND vs OR',
          positions: [
            { id: 'p1', label: 'AND', stance: 'Keep AND', supportingEvidence: ['Current code'] },
            { id: 'p2', label: 'OR', stance: 'Switch OR', supportingEvidence: ['Issue spec'] },
          ],
          unverifiedBoundaries: [],
          evidenceSnapshotAt: 1_700_000_000_000,
        },
      }),
      recommendation: 'Pick option',
      options: [
        { id: 'opt-a', title: 'Option A', businessConsequence: 'Biz A', engineeringConsequence: 'Eng A' },
        { id: 'opt-b', title: 'Option B', businessConsequence: 'Biz B' },
      ],
      replaceExisting: true,
    }),
    z.ZodError,
  );

  // Valid product_rule_conflict persists and hydrates cleanly across runtime restart.
  const conflictBrief = makeSbarBrief('product_rule_conflict', '固定框线模式下超限点数与偏差总和存在两种组合口径', {
    situation: {
      observedPhenomenon: '固定框线模式下超限点数与偏差总和存在两种组合口径',
      scenarioCues: ['固定框线模式', '仅点数超限但偏差总和未超限'],
      businessContext: '直接决定判定结果 PASS 或 FAIL',
    },
    contrastiveRootCause: {
      scenario: '仅点数超限而偏差总和正常',
      currentBehavior: '现行实现要求两项同时超限才判 FAIL',
      expectedBehavior: '待定工单口径主张任一项超限即判 FAIL',
      divergence: '组合逻辑为 AND 与 OR 之争',
    },
    ibis: {
      issue: '固定框线高级规则应采用 AND 还是 OR 组合判定',
      positions: [
        { id: 'pos-and', label: '维持 AND 语义', stance: '与现行全链路及序列用例口径一致', supportingEvidence: ['既有回归通过'] },
        { id: 'pos-or', label: '切换 OR 短路', stance: '对齐工单引用测试主张', supportingEvidence: ['手工用例断言'], opposingEvidence: ['与序列用例互斥'] },
      ],
      unverifiedBoundaries: ['旧版存档项目迁移策略'],
      evidenceSnapshotAt: '2026-12-18T03:00:00Z',
    },
    audit: {
      escalationTier: '第 3 级核心产品规则冲突',
      codeSymbols: ['RangeLineJudgmentCriterion'],
      commitHashes: ['96befb35e'],
      testNames: ['S330016', 'B040317'],
      sideEffects: ['可能影响既有客户序列配置'],
    },
    recommendedOptionId: 'opt-assign-kyle',
  });
  const conflictCreated = z.object({ decision: decisionInterruptSchema }).parse(await fx.action({
    action: 'request_decision',
    requestId: 'dec-prc-valid',
    businessTaskId: w.businessTaskId,
    kind: 'question',
    title: '固定框线高级规则组合语义裁决',
    brief: conflictBrief,
    recommendation: '建议转派产品负责人先统一口径。',
    options: [
      {
        id: 'opt-assign-kyle',
        title: '转派产品负责人确认统一口径',
        businessConsequence: '避免单方修改引发跨模式语义分裂',
        engineeringConsequence: '当前暂不改动源码与回归基线',
      },
      {
        id: 'opt-switch-or',
        title: '按工单要求切换为 OR 短路并同步改用例',
        businessConsequence: '固定框线判定更严格，旧序列需同步调整',
        engineeringConsequence: '需修改核心判定器并重录既有回归基线',
      },
    ],
    replaceExisting: true,
  }));
  await fx.restart();
  const hydratedConflict = fx.runtime.store.decisions.getById(conflictCreated.decision.id);
  assert.deepEqual(hydratedConflict?.brief, conflictBrief);
  assert.equal(hydratedConflict?.options[0]?.businessConsequence, '避免单方修改引发跨模式语义分裂');
  assert.equal(hydratedConflict?.options[1]?.engineeringConsequence, '需修改核心判定器并重录既有回归基线');

  // Rejects when brief.recommendedOptionId does not match options.
  await assert.rejects(
    () => fx.action({
      action: 'request_decision',
      requestId: 'dec-bad-rec-id',
      businessTaskId: w.businessTaskId,
      kind: 'review',
      reviewStage: 'plan',
      title: 'Bad recommendedOptionId',
      brief: makeSbarBrief('technical_plan', 'Mismatched option ID', {
        recommendedOptionId: 'opt-nonexistent',
      }),
      recommendation: 'Reject mismatch',
      options: [{ id: 'opt-only', title: 'Only option' }],
      replaceExisting: true,
    }),
    /recommendedOptionId/i,
  );

  // z.toJSONSchema succeeds for coordinatorActionSchema and exposes all SBAR brief properties.
  const jsonSchema = z.toJSONSchema(coordinatorActionSchema, { io: 'input' }) as {
    oneOf?: Array<{ properties?: Record<string, unknown> }>;
    anyOf?: Array<{ properties?: Record<string, unknown> }>;
  };
  const branches = jsonSchema.oneOf ?? jsonSchema.anyOf ?? [];
  const requestBranch = branches.find(branch => {
    const actionProp = branch.properties?.action as { const?: string } | undefined;
    return actionProp?.const === 'request_decision';
  });
  assert.ok(requestBranch, 'Expected request_decision branch in JSON schema');
  const briefSchema = requestBranch.properties?.brief as { properties?: Record<string, unknown> } | undefined;
  assert.ok(briefSchema?.properties, 'Expected brief properties in JSON schema');
  for (const field of [
    'category',
    'situation',
    'contrastiveRootCause',
    'ibis',
    'audit',
    'headline',
    'facts',
    'changes',
    'verification',
    'risks',
    'recommendedOptionId',
  ]) {
    assert.ok(field in briefSchema.properties, `Expected brief.${field} in JSON schema`);
  }
});

test('request_decision accepts source prior to dispatch, rolls back on validation failure, and surfaces in dashboard', async t => {
  const fx = await createToolsFixture(t);
  fx.config.projects[0]!.trust = {
    byTaskType: { bug: 'auto', feature: 'supervised' },
    manualDefault: 'supervised',
    fallback: 'supervised',
    autoMergeReview: false,
  };

  const jsonSchema = z.toJSONSchema(coordinatorActionSchema, { io: 'input' }) as {
    oneOf?: Array<{ properties?: Record<string, unknown>; required?: string[] }>;
    anyOf?: Array<{ properties?: Record<string, unknown>; required?: string[] }>;
  };
  const requestBranch = (jsonSchema.oneOf ?? jsonSchema.anyOf ?? []).find(
    branch => (branch.properties?.action as { const?: string } | undefined)?.const === 'request_decision',
  );
  assert.ok(requestBranch?.properties && 'source' in requestBranch.properties, 'Expected source in request_decision schema');
  assert.ok(!(requestBranch.required ?? []).includes('businessTaskId'), 'businessTaskId must be optional when source is provided');

  // Missing both businessTaskId and source is rejected
  await assert.rejects(
    () => fx.action({
      action: 'request_decision',
      requestId: 'dec-missing-target',
      kind: 'question',
      title: 'Missing target',
      summary: 'No target supplied',
      brief: makeSbarBrief('general', 'No target supplied'),
      recommendation: 'Supply source',
    }),
    /Business task source or ID is required/i,
  );

  // Register a bug issue (auto trust) with zero Workers dispatched yet
  const bugIssue = issue(1132, { id: 'iss-1132', repository: 'example/app', nativeType: 'Bug', labels: ['bug'] });
  fx.runtime.store.projects.issue('app', bugIssue);

  // Review on auto trust without escalationReason must fail AND not leave an orphan business task behind
  await assert.rejects(
    () => fx.action({
      action: 'request_decision',
      requestId: 'dec-1132-no-esc',
      source: { kind: 'issue', issueId: 'iss-1132' },
      kind: 'review',
      reviewStage: 'plan',
      title: '#1132 triage',
      summary: 'Needs product ruling',
      brief: makeSbarBrief('scope_or_contract', 'Needs product ruling'),
      recommendation: 'Pick A or reassign',
    }),
    /escalationReason/i,
  );
  assert.equal(fx.runtime.store.projects.listBusinessTasks('app').length, 0);

  // Supplying escalationReason creates business task + open decision atomically
  const res1 = z.object({
    decision: decisionInterruptSchema,
    created: z.boolean(),
  }).parse(await fx.action({
    action: 'request_decision',
    requestId: 'dec-1132-v1',
    source: { kind: 'issue', issueId: 'iss-1132' },
    kind: 'review',
    reviewStage: 'plan',
    title: '#1132 triage',
    summary: 'Needs product ruling',
    brief: makeSbarBrief('scope_or_contract', 'Needs product ruling'),
    recommendation: 'Pick A or reassign',
    escalationReason: 'Core contract conflict with existing unit tests',
  }));
  assert.equal(res1.created, true);
  assert.equal(fx.runtime.store.projects.listBusinessTasks('app').length, 1);

  // Dashboard shows the workerless business task as needing attention with an open decision
  const overview = new ProjectDashboardReader(fx.runtime.store, fx.runtime.execution, fx.root).overview();
  const card = overview.businessTasks.find(item => item.id === res1.decision.businessTaskId);
  assert.ok(card);
  assert.equal(card.workers.length, 0);
  assert.equal(card.rollup.status, 'attention');
  assert.equal(card.openDecision?.id, res1.decision.id);
  assert.ok(overview.openDecisions.some(d => d.id === res1.decision.id));

  // Subsequent request_decision with same source & replaceExisting reuses the same business task
  const res2 = z.object({ decision: decisionInterruptSchema, supersededId: z.string().nullable() }).parse(await fx.action({
    action: 'request_decision',
    requestId: 'dec-1132-v2',
    source: { kind: 'issue', issueId: 'iss-1132' },
    kind: 'review',
    reviewStage: 'plan',
    title: '#1132 triage v2',
    summary: 'Updated ruling options',
    brief: makeSbarBrief('scope_or_contract', 'Updated ruling options'),
    recommendation: 'Pick A',
    replaceExisting: true,
    escalationReason: 'Core contract conflict with existing unit tests',
  }));
  assert.equal(res2.decision.businessTaskId, res1.decision.businessTaskId);
  assert.equal(res2.supersededId, res1.decision.id);

  // Conflicting businessTaskId + source is rejected
  fx.receiveOwner('input-564', 'Clarify #564 before dispatch');
  await assert.rejects(
    () => fx.action({
      action: 'request_decision',
      requestId: 'dec-conflict',
      businessTaskId: res1.decision.businessTaskId,
      source: { kind: 'input', inputId: 'input-564' },
      kind: 'question',
      title: 'Conflict',
      summary: 'Mismatched source',
      brief: makeSbarBrief('general', 'Mismatched source'),
      recommendation: 'Reject',
    }),
    /conflicts with supplied source/i,
  );

  // Subsequent dispatch with same issue source reuses the same business task
  const dispatched = await fx.dispatch('disp-1132', { kind: 'issue', issueId: 'iss-1132' });
  assert.equal(dispatched.businessTaskId, res1.decision.businessTaskId);

  // Manual input source also works prior to dispatch, and cancelling lets the workerless task archive cleanly
  const inputDec = z.object({ decision: decisionInterruptSchema }).parse(await fx.action({
    action: 'request_decision',
    requestId: 'dec-564-v1',
    source: { kind: 'input', inputId: 'input-564' },
    kind: 'question',
    title: '#564 clarification',
    summary: 'Reassign or fix?',
    brief: makeSbarBrief('general', 'Reassign or fix?'),
    recommendation: 'Confirm option',
  }));
  await fx.action({
    action: 'cancel_decision',
    requestId: 'cancel-564',
    decisionId: inputDec.decision.id,
    reason: 'Confirmed reassignment',
  });
  const biz564 = fx.runtime.store.projects.getBusinessTask('app', inputDec.decision.businessTaskId);
  await fx.action({
    action: 'set_business_task_lifecycle',
    requestId: 'archive-564',
    businessTaskId: biz564.id,
    expectedVersion: biz564.version,
    lifecycle: { kind: 'historical', outcome: 'terminated', summary: 'Reassigned after confirmation' },
  });
  assert.equal(fx.runtime.store.projects.getBusinessTask('app', biz564.id).lifecycle.kind, 'historical');
});
