import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { configSchema } from '../src/config.js';
import { ControlPlaneRuntime } from '../src/control/runtime.js';
import type { IncomingMessage, InputProvenance, Source } from '../src/domain.js';
import type { ExecutionCapabilities } from '../src/execution.js';
import { CodexFake, FeishuFake, GitHubFake, issue } from './fakes.js';
import { testExecution } from './test-config.js';

function sha256Json(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function canonicalIssueHash(source: Source): string {
  return sha256Json({
    id: source.id,
    repository: source.repository,
    number: source.number,
    url: source.url,
    title: source.title,
    body: source.body,
    state: source.state,
    assignees: [...new Set(source.assignees)].sort(),
    labels: [...new Set(source.labels)].sort(),
    nativeType: source.nativeType,
    isPullRequest: source.isPullRequest,
  });
}

function pr123IssueHash(source: Source): string {
  return sha256Json({
    id: source.id,
    repository: source.repository,
    number: source.number,
    url: source.url,
    title: source.title,
    body: source.body,
    state: source.state,
    assignees: [...new Set(source.assignees)].sort(),
    labels: [...new Set(source.labels)].sort(),
    nativeType: source.nativeType,
    isPullRequest: source.isPullRequest,
    draft: source.draft ?? false,
    mergedAt: source.mergedAt ?? null,
  });
}

class NonSteeringBatchAgyFake extends CodexFake {
  readonly capabilities: ExecutionCapabilities = {
    backend: 'agy',
    supportsMidTurnSteer: false,
    supportsNativeApprovals: true,
    supportsNativeQuestions: true,
    supportsStatelessTitle: true,
    ownsCanonicalHistory: true,
    supportsBatchDelivery: true,
  };

  override async createThread(input: Parameters<CodexFake['createThread']>[0]): Promise<string> {
    const rawId = await super.createThread(input);
    const agyId = `agy-${rawId}`;
    const snap = this.threads.get(rawId)!;
    this.threads.delete(rawId);
    snap.threadId = agyId;
    this.threads.set(agyId, snap);
    return agyId;
  }
}

async function createCoordinatorFixture(t: TestContext, options: { maxItems?: number } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'agent-loop-prio-'));
  const agyProfile = { backend: 'agy' as const, model: 'gemini-4-neon', reasoningEffort: 'high' as const };
  const config = configSchema.parse({
    execution: {
      coordinator: agyProfile,
      worker: testExecution.worker,
    },
    mailbox: {
      batch: {
        enabled: true,
        maxItems: options.maxItems ?? 6,
        maxChars: 24_576,
      },
    },
    dataDir: root,
    feishu: { userOpenId: 'owner' },
    recovery: { maxAttempts: 2, retryDelayMs: 1 },
    projects: [{
      id: 'proj',
      name: 'Fingerprint & Priority Project',
      directory: root,
      repositories: [{
        name: 'example/project',
        criteria: { states: ['open'], taskTypes: ['bug'] },
      }],
    }],
  });
  const github = new GitHubFake();
  const feishu = new FeishuFake();
  const codex = new CodexFake();
  const agy = new NonSteeringBatchAgyFake();
  const loop = new ControlPlaneRuntime(config, { github, feishu, codex, agy });
  t.after(async () => {
    await loop.close();
    await rm(root, { recursive: true, force: true });
  });

  const emitTurnEnd = (threadId: string, summary: string) => {
    const turnId = agy.snapshot(threadId).turnId!;
    agy.complete(threadId, summary);
    agy.onEvent?.({
      threadId,
      turnId,
      itemId: null,
      kind: 'turn_end',
      label: '完成',
      text: '',
      createdAt: Date.now(),
    });
  };

  return { root, config, github, feishu, codex, agy, loop, emitTurnEnd };
}

function makeMessage(id: string, chatId: string, text: string): IncomingMessage {
  return {
    id,
    chatId,
    chatType: 'group',
    senderId: 'owner',
    text,
    attachments: [],
    createdAt: Date.now(),
  };
}

function agentProvenance(coordinatorId: string, eventId: string, category: string): InputProvenance {
  return {
    kind: 'agent',
    projectId: 'proj',
    taskId: coordinatorId,
    eventId,
    category,
  };
}

test('pre-PR #123 tracked issue row emits zero github_issue events when polling identical Source with draft and mergedAt', async t => {
  const fx = await createCoordinatorFixture(t);

  const prePr123Source = issue(301, {
    title: 'Legacy tracked issue',
    body: 'Observed before PR 123',
    assignees: ['bob', 'alice'],
    labels: ['bug', 'p1'],
    updatedAt: '2026-11-04T01:00:00Z',
  });
  fx.github.sources = [prePr123Source];
  await fx.loop.collect();

  const coordinatorId = fx.loop.store.projects.routing('proj')!.coordinatorTaskId;
  const expectedCanonicalHash = canonicalIssueHash(prePr123Source);

  const rowBefore = fx.loop.store.db.prepare(
    'SELECT content_hash, revision_seq FROM project_issues WHERE project_id = ? AND issue_id = ?',
  ).get('proj', prePr123Source.id) as { content_hash: string; revision_seq: number };
  assert.equal(rowBefore.content_hash, expectedCanonicalHash);
  assert.equal(rowBefore.revision_seq, 1);

  const issueEventsBefore = fx.loop.store.mailbox.inputs(coordinatorId)
    .filter(item => item.provenance.kind === 'agent' && item.provenance.category === 'github_issue');
  assert.equal(issueEventsBefore.length, 1);

  // Poll the exact same issue with PR #123 optional PR metadata populated by GitHubAdapter.source()
  fx.github.sources = [{
    ...prePr123Source,
    draft: false,
    mergedAt: null,
  }];
  await fx.loop.collect();

  const rowAfter = fx.loop.store.db.prepare(
    'SELECT content_hash, revision_seq FROM project_issues WHERE project_id = ? AND issue_id = ?',
  ).get('proj', prePr123Source.id) as { content_hash: string; revision_seq: number };
  assert.equal(rowAfter.revision_seq, 1);
  assert.equal(rowAfter.content_hash, expectedCanonicalHash);

  const revisionCount = fx.loop.store.db.prepare(
    "SELECT COUNT(*) AS count FROM github_revisions WHERE project_id = ? AND object_kind = 'issue' AND object_id = ?",
  ).get('proj', prePr123Source.id) as { count: number };
  assert.equal(revisionCount.count, 1);

  const issueEventsAfter = fx.loop.store.mailbox.inputs(coordinatorId)
    .filter(item => item.provenance.kind === 'agent' && item.provenance.category === 'github_issue');
  assert.equal(issueEventsAfter.length, 1);
});

test('PR #123 tracked issue row silently normalizes content_hash to canonical without spurious events and still wakes on genuine edits', async t => {
  const fx = await createCoordinatorFixture(t);

  const pr123Source: Source = {
    ...issue(302, {
      title: 'PR123 tracked issue',
      body: 'Stored with PR 123 hash',
      assignees: ['alice'],
      labels: ['bug'],
      updatedAt: '2026-11-04T02:00:00Z',
    }),
    draft: false,
    mergedAt: null,
  };
  const expectedCanonicalHash = canonicalIssueHash(pr123Source);
  const legacyPr123Hash = pr123IssueHash(pr123Source);
  assert.notEqual(legacyPr123Hash, expectedCanonicalHash);

  fx.github.sources = [pr123Source];
  await fx.loop.collect();

  // Force the stored row & revision to hold the exact PR #123 legacy hash
  fx.loop.store.db.prepare(
    'UPDATE project_issues SET content_hash = ? WHERE project_id = ? AND issue_id = ?',
  ).run(legacyPr123Hash, 'proj', pr123Source.id);
  fx.loop.store.db.prepare(
    "UPDATE github_revisions SET content_hash = ? WHERE project_id = ? AND object_kind = 'issue' AND object_id = ?",
  ).run(legacyPr123Hash, 'proj', pr123Source.id);

  const coordinatorId = fx.loop.store.projects.routing('proj')!.coordinatorTaskId;
  const issueEventsBefore = fx.loop.store.mailbox.inputs(coordinatorId)
    .filter(item => item.provenance.kind === 'agent' && item.provenance.category === 'github_issue');
  assert.equal(issueEventsBefore.length, 1);

  // Re-poll identical Source: must emit 0 new events, keep revision_seq = 1, and normalize content_hash
  await fx.loop.collect();

  const rowNormalized = fx.loop.store.db.prepare(
    'SELECT content_hash, revision_seq FROM project_issues WHERE project_id = ? AND issue_id = ?',
  ).get('proj', pr123Source.id) as { content_hash: string; revision_seq: number };
  assert.equal(rowNormalized.revision_seq, 1);
  assert.equal(rowNormalized.content_hash, expectedCanonicalHash);

  const issueEventsAfterNorm = fx.loop.store.mailbox.inputs(coordinatorId)
    .filter(item => item.provenance.kind === 'agent' && item.provenance.category === 'github_issue');
  assert.equal(issueEventsAfterNorm.length, 1);

  // Genuine title/label mutation must still emit an update event and bump revision_seq to 2
  const editedSource: Source = {
    ...pr123Source,
    title: 'PR123 tracked issue (title edited)',
    labels: ['bug', 'urgent'],
    updatedAt: '2026-11-04T02:05:00Z',
  };
  fx.github.sources = [editedSource];
  await fx.loop.collect();

  const rowAfterEdit = fx.loop.store.db.prepare(
    'SELECT content_hash, revision_seq FROM project_issues WHERE project_id = ? AND issue_id = ?',
  ).get('proj', pr123Source.id) as { content_hash: string; revision_seq: number };
  assert.equal(rowAfterEdit.revision_seq, 2);
  assert.equal(rowAfterEdit.content_hash, canonicalIssueHash(editedSource));

  const issueEventsAfterEdit = fx.loop.store.mailbox.inputs(coordinatorId)
    .filter(item => item.provenance.kind === 'agent' && item.provenance.category === 'github_issue');
  assert.equal(issueEventsAfterEdit.length, 2);
});

test('coordinator mailbox prioritizes owner user and agent_message ahead of bulk GitHub feed, isolates batches, preserves interactive FIFO, and respects uncertain/delivering barriers', async t => {
  const fx = await createCoordinatorFixture(t, { maxItems: 6 });
  await fx.loop.projects.ensure();
  await fx.loop.tick();

  const coordinatorId = fx.loop.store.projects.routing('proj')!.coordinatorTaskId;
  const coordinator = fx.loop.store.actors.task(coordinatorId);
  assert.ok(coordinator.threadId);
  assert.ok(coordinator.chatId);
  assert.equal(fx.agy.starts.length, 1);

  fx.emitTurnEnd(fx.agy.starts[0]!.threadId, 'Project started.');
  await fx.loop.tick();

  // 1. Queue 10 external GitHub feed events followed by an owner user message
  const feedCategories = [
    'github_issue',
    'github_comment',
    'github_watch_update',
    'github_watch_comment',
  ] as const;
  for (let i = 1; i <= 10; i++) {
    const category = feedCategories[(i - 1) % feedCategories.length]!;
    const id = `gh-feed-${i}`;
    fx.loop.store.mailbox.receive(
      coordinatorId,
      makeMessage(id, '', `GitHub feed event ${i} (${category})`),
      'source',
      agentProvenance(coordinatorId, id, category),
    );
  }
  const ownerMsg = makeMessage('owner-urgent-1', coordinator.chatId, 'Owner urgent question');
  fx.loop.store.mailbox.receive(coordinatorId, ownerMsg, 'user', { kind: 'user', message: ownerMsg });

  await fx.loop.tick();

  // Owner user message MUST be delivered FIRST and NOT merged into any GitHub feed batch
  assert.equal(fx.agy.starts.length, 2);
  const ownerDelivery = fx.agy.starts[1]!;
  assert.equal(ownerDelivery.deliveryId, 'owner-urgent-1');
  assert.equal(ownerDelivery.additionalDeliveryIds, undefined);
  assert.equal(fx.loop.store.mailbox.input(coordinatorId, 'owner-urgent-1')?.status, 'delivered');
  for (let i = 1; i <= 10; i++) {
    assert.equal(fx.loop.store.mailbox.input(coordinatorId, `gh-feed-${i}`)?.status, 'pending');
  }

  // After owner turn finishes, GitHub feed events drain in original seq order in clean batches
  fx.emitTurnEnd(coordinator.threadId, 'Answered owner.');
  await fx.loop.lanes.drain();

  assert.equal(fx.agy.starts.length, 3);
  assert.equal(fx.agy.starts[2]?.deliveryId, 'gh-feed-1');
  assert.deepEqual(fx.agy.starts[2]?.additionalDeliveryIds, [
    'gh-feed-2',
    'gh-feed-3',
    'gh-feed-4',
    'gh-feed-5',
    'gh-feed-6',
  ]);

  fx.emitTurnEnd(coordinator.threadId, 'Processed feed batch 1.');
  await fx.loop.lanes.drain();

  assert.equal(fx.agy.starts.length, 4);
  assert.equal(fx.agy.starts[3]?.deliveryId, 'gh-feed-7');
  assert.deepEqual(fx.agy.starts[3]?.additionalDeliveryIds, [
    'gh-feed-8',
    'gh-feed-9',
    'gh-feed-10',
  ]);

  fx.emitTurnEnd(coordinator.threadId, 'Processed feed batch 2.');
  await fx.loop.lanes.drain();

  // 2. Keep agent_message ahead of GitHub feed while preserving FIFO between agent_message and user,
  //    and never merging interactive inputs with GitHub feed
  fx.loop.store.mailbox.receive(
    coordinatorId,
    makeMessage('gh-mix-1', '', 'GitHub mix 1'),
    'source',
    agentProvenance(coordinatorId, 'gh-mix-1', 'github_issue'),
  );
  fx.loop.store.mailbox.receive(
    coordinatorId,
    makeMessage('agent-msg-1', '', 'Worker report'),
    'source',
    {
      kind: 'agent_message',
      projectId: 'proj',
      fromTaskId: 'worker-1',
      toTaskId: coordinatorId,
      requestId: 'req-worker-1',
      references: [],
      sources: [],
    },
  );
  const ownerMsg2 = makeMessage('owner-mix-2', coordinator.chatId, 'Owner follow-up');
  fx.loop.store.mailbox.receive(coordinatorId, ownerMsg2, 'user', { kind: 'user', message: ownerMsg2 });
  fx.loop.store.mailbox.receive(
    coordinatorId,
    makeMessage('gh-mix-2', '', 'GitHub mix 2'),
    'source',
    agentProvenance(coordinatorId, 'gh-mix-2', 'github_watch_update'),
  );

  await fx.loop.tick();

  assert.equal(fx.agy.starts.length, 5);
  const interactiveBatch = fx.agy.starts[4]!;
  assert.equal(interactiveBatch.deliveryId, 'agent-msg-1');
  assert.deepEqual(interactiveBatch.additionalDeliveryIds, ['owner-mix-2']);
  assert.equal(fx.loop.store.mailbox.input(coordinatorId, 'gh-mix-1')?.status, 'pending');
  assert.equal(fx.loop.store.mailbox.input(coordinatorId, 'gh-mix-2')?.status, 'pending');

  fx.emitTurnEnd(coordinator.threadId, 'Handled interactive batch.');
  await fx.loop.lanes.drain();

  assert.equal(fx.agy.starts.length, 6);
  assert.equal(fx.agy.starts[5]?.deliveryId, 'gh-mix-1');
  assert.deepEqual(fx.agy.starts[5]?.additionalDeliveryIds, ['gh-mix-2']);

  fx.emitTurnEnd(coordinator.threadId, 'Handled gh-mix batch.');
  await fx.loop.lanes.drain();

  // 3. NEVER reorder past an uncertain barrier
  fx.loop.store.mailbox.receive(
    coordinatorId,
    makeMessage('gh-barrier-uncertain', '', 'Uncertain GitHub issue'),
    'source',
    agentProvenance(coordinatorId, 'gh-barrier-uncertain', 'github_issue'),
  );
  fx.loop.store.mailbox.markInput('gh-barrier-uncertain', 'uncertain', 'Transport ack lost');
  fx.loop.store.mailbox.receive(
    coordinatorId,
    makeMessage('gh-behind-uncertain', '', 'GitHub watch behind uncertain'),
    'source',
    agentProvenance(coordinatorId, 'gh-behind-uncertain', 'github_watch_update'),
  );
  const ownerBehindUncertain = makeMessage('owner-behind-uncertain', coordinator.chatId, 'Owner behind uncertain');
  fx.loop.store.mailbox.receive(
    coordinatorId,
    ownerBehindUncertain,
    'user',
    { kind: 'user', message: ownerBehindUncertain },
  );

  const startsBeforeUncertainTick = fx.agy.starts.length;
  await fx.loop.tick();

  assert.equal(fx.agy.starts.length, startsBeforeUncertainTick);
  assert.equal(fx.loop.store.mailbox.input(coordinatorId, 'gh-barrier-uncertain')?.status, 'uncertain');
  assert.equal(fx.loop.store.mailbox.input(coordinatorId, 'owner-behind-uncertain')?.status, 'pending');
  assert.equal(fx.loop.store.mailbox.input(coordinatorId, 'gh-behind-uncertain')?.status, 'pending');

  // Releasing the uncertain barrier allows owner message to go first ahead of gh-behind-uncertain
  await fx.loop.control(coordinatorId, 'release_uncertain');
  assert.equal(fx.loop.store.mailbox.input(coordinatorId, 'gh-barrier-uncertain')?.status, 'dropped');
  assert.equal(fx.agy.starts.length, startsBeforeUncertainTick + 1);
  assert.equal(fx.agy.starts.at(-1)?.deliveryId, 'owner-behind-uncertain');
  assert.equal(fx.agy.starts.at(-1)?.additionalDeliveryIds, undefined);
  assert.equal(fx.loop.store.mailbox.input(coordinatorId, 'gh-behind-uncertain')?.status, 'pending');

  fx.emitTurnEnd(coordinator.threadId, 'Handled owner after uncertain release.');
  await fx.loop.lanes.drain();
  assert.equal(fx.agy.starts.at(-1)?.deliveryId, 'gh-behind-uncertain');

  fx.emitTurnEnd(coordinator.threadId, 'Handled gh behind uncertain.');
  await fx.loop.lanes.drain();

  // 4. NEVER reorder past a delivering barrier
  fx.loop.store.mailbox.receive(
    coordinatorId,
    makeMessage('gh-barrier-delivering', '', 'Delivering GitHub issue'),
    'source',
    agentProvenance(coordinatorId, 'gh-barrier-delivering', 'github_issue'),
  );
  fx.loop.store.mailbox.markInput('gh-barrier-delivering', 'delivering');
  const ownerBehindDelivering = makeMessage('owner-behind-delivering', coordinator.chatId, 'Owner behind delivering');
  fx.loop.store.mailbox.receive(
    coordinatorId,
    ownerBehindDelivering,
    'user',
    { kind: 'user', message: ownerBehindDelivering },
  );

  const startsBeforeDeliveringTick = fx.agy.starts.length;
  await fx.loop.tick();

  assert.equal(fx.agy.starts.length, startsBeforeDeliveringTick);
  assert.equal(fx.loop.store.mailbox.input(coordinatorId, 'gh-barrier-delivering')?.status, 'uncertain');
  assert.equal(fx.loop.store.mailbox.input(coordinatorId, 'owner-behind-delivering')?.status, 'pending');
});
