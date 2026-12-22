import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { applyReloadableConfig, configSchema, ExecutionConfigWatcher, loadConfig } from '../src/config.js';
import {
  DEFAULT_TRUST_POLICY,
  isContinuationProvenance,
  mailboxOriginFromProvenance,
  projectConfigSchema,
  resolveDefaultTrustLevel,
  type BusinessSource,
  type InputProvenance,
} from '../src/domain.js';
import { ControlPlaneStore, REQUIRED_V7_TABLES, SCHEMA_VERSION, V5_SCHEMA_DDL, V6_SCHEMA_DDL } from '../src/storage/index.js';
import { testExecution } from './test-config.js';

function seedProjectAndBusinessTask(store: ControlPlaneStore, dir: string, projectId = 'proj-a') {
  store.projects.ensureProjectRow(projectConfigSchema.parse({
    id: projectId,
    name: `Project ${projectId}`,
    directory: join(dir, projectId),
    repositories: [],
  }));
  const coord = store.actors.createCoordinator({
    id: `coord-${projectId}`,
    projectId,
    sourceId: `project:${projectId}:coord`,
    prompt: `Coordinate ${projectId}`,
    contextDirectory: join(dir, 'ctx', projectId),
    skillPath: null,
  });
  const source: BusinessSource = {
    kind: 'manual',
    messageId: `msg-${projectId}-1`,
    chatId: `chat-${projectId}`,
    senderId: 'owner',
    text: 'Implement feature X',
    attachments: [],
    createdAt: 1_000,
  };
  const task = store.projects.createBusinessTask(projectId, coord.id, source);
  return { coord, task, source };
}

test('v5 database upgrades atomically to v7 preserving business_tasks, mailbox attachments, and enabling decision_resolution provenance', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-loop-v5-to-v6-'));
  let store: ControlPlaneStore | null = null;
  t.after(async () => {
    store?.close();
    await rm(dir, { recursive: true, force: true });
  });

  // Build an exact v5 SQLite database with pre-existing business_task and mailbox + attachment rows.
  const raw = new DatabaseSync(join(dir, 'tasks.sqlite'));
  raw.exec('PRAGMA foreign_keys = ON;');
  raw.exec(V5_SCHEMA_DDL);
  raw.exec('PRAGMA user_version = 5;');
  raw.prepare("INSERT INTO projects (id, name, canonical_directory, created_at, updated_at) VALUES ('p5', 'Proj 5', ?, 100, 100)")
    .run(join(dir, 'repo'));
  raw.prepare(`
    INSERT INTO actors (
      id, project_id, source_id, role, context_directory, skill_path,
      lifecycle_status, execution_status, coordinator_prompt, created_at, updated_at
    ) VALUES ('coord-5', 'p5', 'project:p5', 'coordinator', ?, NULL, 'idle', 'idle', 'Coordinate p5.', 100, 100)
  `).run(join(dir, 'ctx'));
  raw.prepare(`
    INSERT INTO business_tasks (
      id, project_id, coordinator_actor_id, title, source_kind, source_identity, source_json,
      lifecycle_kind, lifecycle_outcome, lifecycle_summary, lifecycle_at, lifecycle_author_actor_id,
      version, created_at, updated_at
    ) VALUES (
      'bt-v5-1', 'p5', 'coord-5', 'Existing v5 bug', 'coordinator-goal', '["coordinator-goal","coord-5","1"]',
      '{"kind":"coordinator-goal","coordinatorTaskId":"coord-5","version":1,"key":"g1","text":"Existing v5 bug","createdAt":100}',
      'active', NULL, 'Active', 100, 'coord-5', 1, 100, 100
    )
  `).run();
  raw.prepare(`
    INSERT INTO business_task_events (
      business_task_id, version, event_kind, worker_actor_id, lifecycle_kind, lifecycle_outcome, lifecycle_summary, author_actor_id, at
    ) VALUES ('bt-v5-1', 1, 'created', NULL, NULL, NULL, NULL, 'coord-5', 100)
  `).run();
  raw.prepare(`
    INSERT INTO actor_mailbox (
      id, actor_id, provenance_kind, sender_id, source_chat_id, chat_type, from_actor_id,
      text, reply_to_json, provenance_json, associated_request_id, status, error, created_at, updated_at
    ) VALUES (
      'mb-v5-1', 'coord-5', 'user', 'owner', 'chat-5', 'group', NULL,
      'Original request', NULL,
      '{"kind":"user","message":{"id":"mb-v5-1","chatId":"chat-5","senderId":"owner","text":"Original request","attachments":[],"createdAt":100,"chatType":"group"}}',
      NULL, 'delivered', NULL, 100, 100
    )
  `).run();
  raw.prepare(`
    INSERT INTO mailbox_attachments (mailbox_item_id, ordinal, attachment_key, name, kind)
    VALUES ('mb-v5-1', 0, 'att-key-1', 'spec.md', 'file')
  `).run();
  raw.close();

  // Read-only open against v5 DB must expose dbSchemaVersion=5 and degrade decision queries safely.
  const ro = new ControlPlaneStore(dir, { readOnly: true });
  assert.equal(ro.isAvailable(), true);
  assert.equal(ro.db.dbSchemaVersion, 5);
  const roTasks = ro.projects.listBusinessTasks('p5');
  assert.equal(roTasks.length, 1);
  assert.equal(roTasks[0]?.id, 'bt-v5-1');
  assert.equal(roTasks[0]?.trustLevel, 'supervised');
  assert.equal(roTasks[0]?.trustSource, 'project_default');
  assert.equal(roTasks[0]?.trustUpdatedAt, null);
  assert.equal(ro.decisions.getById('dec-any'), null);
  assert.equal(ro.decisions.getOpenForBusinessTask('bt-v5-1'), null);
  assert.deepEqual(ro.decisions.listOpen('p5'), []);
  assert.deepEqual(ro.decisions.listByBusinessTask('bt-v5-1'), []);
  assert.deepEqual(ro.decisions.listRecent('p5'), []);
  assert.equal(ro.decisions.hasOpenDecision('bt-v5-1'), false);
  assert.deepEqual(ro.decisions.listDeliveries('dec-any'), []);
  assert.deepEqual(ro.decisions.listActionableDeliveries('feishu_card', 1_000), []);
  ro.close();

  // Writable open upgrades v5 -> v7 atomically.
  store = new ControlPlaneStore(dir);

  assert.equal(store.db.dbSchemaVersion, SCHEMA_VERSION);
  const versionRow = store.db.prepare('PRAGMA user_version').get() as { user_version: number };
  assert.equal(versionRow.user_version, SCHEMA_VERSION);

  const tables = (store.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{ name: string }>)
    .map(row => row.name);
  assert.deepEqual(tables, [...REQUIRED_V7_TABLES].sort());

  const upgradedTasks = store.projects.listBusinessTasks('p5');
  assert.equal(upgradedTasks.length, 1);
  assert.equal(upgradedTasks[0]?.trustLevel, 'supervised');
  assert.equal(upgradedTasks[0]?.trustSource, 'project_default');
  assert.equal(upgradedTasks[0]?.trustUpdatedAt, null);

  // Existing mailbox item and attachment remain intact, and decision_resolution provenance can be inserted.
  const resolutionProvenance: InputProvenance = {
    kind: 'decision_resolution',
    projectId: 'p5',
    businessTaskId: 'bt-v5-1',
    decisionId: 'dec-1',
    version: 1,
    action: 'approve',
    note: 'Proceed with plan',
    channel: 'local_web',
    actorIdentity: 'owner',
  };
  assert.equal(mailboxOriginFromProvenance('decision_resolution'), 'user');
  assert.equal(isContinuationProvenance(resolutionProvenance), true);

  const received = store.mailbox.receive(
    'coord-5',
    {
      id: 'mb-dec-res-1',
      chatId: '',
      senderId: 'owner',
      text: 'Approved decision dec-1',
      attachments: [],
      createdAt: 2_000,
      chatType: 'group',
    },
    'user',
    resolutionProvenance,
  );
  assert.equal(received, true);

  const userInputs = store.mailbox.inputs('coord-5', { origin: 'user' });
  assert.equal(userInputs.length, 2);
  assert.equal(userInputs[0]?.id, 'mb-v5-1');
  assert.equal(userInputs[0]?.message.attachments[0]?.name, 'spec.md');
  assert.equal(userInputs[1]?.id, 'mb-dec-res-1');
  assert.equal(userInputs[1]?.origin, 'user');
  assert.deepEqual(userInputs[1]?.provenance, resolutionProvenance);
  assert.equal(store.mailbox.inputs('coord-5', { origin: 'source' }).length, 0);
});

test('decision_interrupts enforces single open decision per business task, idempotency, and replaceExisting supersession', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-loop-decision-create-'));
  const store = new ControlPlaneStore(dir);
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });

  const { coord, task } = seedProjectAndBusinessTask(store, dir);

  const first = store.decisions.createDecision({
    projectId: 'proj-a',
    businessTaskId: task.id,
    coordinatorId: coord.id,
    kind: 'review',
    reviewStage: 'plan',
    title: 'Approve plan v1',
    summary: 'Plan splits module into two services.',
    recommendation: 'Approve recommended split.',
    options: [
      { id: 'opt-a', title: 'Recommended split', description: 'Keep API compatibility' },
      { id: 'opt-b', title: 'Minimal patch' },
    ],
    artifacts: ['tasks/coord/plan-v1.md'],
    requestId: 'req-plan-1',
    now: 10_000,
  });
  assert.equal(first.created, true);
  assert.equal(first.supersededId, null);
  assert.equal(first.decision.status, 'open');
  assert.equal(first.decision.version, 1);
  assert.equal(store.decisions.hasOpenDecision(task.id), true);
  assert.equal(store.decisions.getOpenForBusinessTask(task.id)?.id, first.decision.id);

  // Idempotent replay with identical payload returns existing decision without creating a duplicate.
  const replay = store.decisions.createDecision({
    projectId: 'proj-a',
    businessTaskId: task.id,
    coordinatorId: coord.id,
    kind: 'review',
    reviewStage: 'plan',
    title: 'Approve plan v1',
    summary: 'Plan splits module into two services.',
    recommendation: 'Approve recommended split.',
    options: [
      { id: 'opt-a', title: 'Recommended split', description: 'Keep API compatibility' },
      { id: 'opt-b', title: 'Minimal patch' },
    ],
    artifacts: ['tasks/coord/plan-v1.md'],
    requestId: 'req-plan-1',
    now: 11_000,
  });
  assert.equal(replay.created, false);
  assert.equal(replay.decision.id, first.decision.id);

  // Same requestId with different content must be rejected.
  assert.throws(() => store.decisions.createDecision({
    projectId: 'proj-a',
    businessTaskId: task.id,
    coordinatorId: coord.id,
    kind: 'review',
    reviewStage: 'plan',
    title: 'Mutated plan v1',
    summary: 'Different summary',
    recommendation: 'Approve',
    requestId: 'req-plan-1',
  }), /different content/);

  // Creating a second open decision without replaceExisting is rejected by repository guard.
  assert.throws(() => store.decisions.createDecision({
    projectId: 'proj-a',
    businessTaskId: task.id,
    coordinatorId: coord.id,
    kind: 'question',
    title: 'Clarify scope',
    summary: 'Need clarification',
    recommendation: 'Option A',
    requestId: 'req-plan-2',
  }), /already has an open decision/);

  // Partial unique index idx_decision_interrupts_one_open_per_task also hard-rejects at the SQLite layer.
  assert.throws(() => {
    store.db.prepare(`
      INSERT INTO decision_interrupts (
        id, project_id, business_task_id, coordinator_id, kind, review_stage,
        title, summary, recommendation, options_json, artifacts_json,
        request_id, version, status, created_at, updated_at
      ) VALUES ('raw-dup', 'proj-a', ?, ?, 'question', NULL, 'Raw', 'Raw', 'Raw', '[]', '[]', 'raw-req', 1, 'open', 1, 1)
    `).run(task.id, coord.id);
  }, /UNIQUE constraint failed/);

  // Seed deliveries on first decision: active ones (pending, sent, failed) must move to closing on supersede, while closed stays closed.
  store.decisions.upsertPendingDelivery({ decisionId: first.decision.id, channel: 'feishu_card', targetKey: 'chat:1:gen:0', now: 10_100 });
  store.decisions.markDeliverySent({
    decisionId: first.decision.id,
    channel: 'feishu_card',
    targetKey: 'chat:1:gen:0',
    externalCardId: 'card-1',
    externalMessageId: 'om-1',
    sequence: 1,
    now: 10_200,
  });
  store.decisions.upsertPendingDelivery({ decisionId: first.decision.id, channel: 'mobile_push', targetKey: 'dev:1', now: 10_100 });
  store.decisions.recordDeliveryFailure({
    decisionId: first.decision.id,
    channel: 'mobile_push',
    targetKey: 'dev:1',
    error: 'timeout',
    nextRetryAt: 20_000,
    now: 10_300,
  });
  store.decisions.upsertPendingDelivery({ decisionId: first.decision.id, channel: 'webhook', targetKey: 'old', now: 10_100 });
  store.decisions.markDeliveryClosed({ decisionId: first.decision.id, channel: 'webhook', targetKey: 'old', now: 10_400 });

  // replaceExisting: true atomically supersedes first decision, updates deliveries, and creates replacement.
  const replacement = store.decisions.createDecision({
    projectId: 'proj-a',
    businessTaskId: task.id,
    coordinatorId: coord.id,
    kind: 'review',
    reviewStage: 'plan',
    title: 'Approve plan v2',
    summary: 'Updated plan addressing edge cases.',
    recommendation: 'Approve v2.',
    requestId: 'req-plan-v2',
    replaceExisting: true,
    now: 12_000,
  });
  assert.equal(replacement.created, true);
  assert.equal(replacement.supersededId, first.decision.id);
  assert.equal(replacement.decision.status, 'open');

  const superseded = store.decisions.getById(first.decision.id)!;
  assert.equal(superseded.status, 'superseded');
  assert.equal(superseded.supersededById, replacement.decision.id);
  assert.equal(store.decisions.getOpenForBusinessTask(task.id)?.id, replacement.decision.id);

  const oldDeliveries = new Map(store.decisions.listDeliveries(first.decision.id).map(d => [`${d.channel}:${d.targetKey}`, d]));
  assert.equal(oldDeliveries.get('feishu_card:chat:1:gen:0')?.state, 'closing');
  assert.equal(oldDeliveries.get('mobile_push:dev:1')?.state, 'closing');
  assert.equal(oldDeliveries.get('mobile_push:dev:1')?.nextRetryAt, null);
  assert.equal(oldDeliveries.get('webhook:old')?.state, 'closed');

  // Replay of replacement requestId still returns supersededId consistently.
  const replacementReplay = store.decisions.createDecision({
    projectId: 'proj-a',
    businessTaskId: task.id,
    coordinatorId: coord.id,
    kind: 'review',
    reviewStage: 'plan',
    title: 'Approve plan v2',
    summary: 'Updated plan addressing edge cases.',
    recommendation: 'Approve v2.',
    requestId: 'req-plan-v2',
    replaceExisting: true,
    now: 13_000,
  });
  assert.equal(replacementReplay.created, false);
  assert.equal(replacementReplay.supersededId, first.decision.id);
});

test('resolveDecision optimistic lock and cancelDecision transition deliveries cleanly', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-loop-decision-resolve-'));
  const store = new ControlPlaneStore(dir);
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });

  const { coord, task } = seedProjectAndBusinessTask(store, dir);
  const { decision } = store.decisions.createDecision({
    projectId: 'proj-a',
    businessTaskId: task.id,
    coordinatorId: coord.id,
    kind: 'review',
    reviewStage: 'merge',
    title: 'Ready to merge',
    summary: 'All tests passed.',
    recommendation: 'Merge PR.',
    requestId: 'req-merge-1',
    now: 1_000,
  });

  store.decisions.upsertPendingDelivery({ decisionId: decision.id, channel: 'feishu_card', targetKey: 'chat:1:gen:0', now: 1_100 });
  store.decisions.markDeliverySent({
    decisionId: decision.id,
    channel: 'feishu_card',
    targetKey: 'chat:1:gen:0',
    externalCardId: 'ck-1',
    externalMessageId: 'om-1',
    sequence: 1,
    now: 1_200,
  });

  // Not found
  assert.deepEqual(store.decisions.resolveDecision({
    decisionId: 'missing-id',
    expectedVersion: 1,
    action: 'approve',
    channel: 'local_web',
    actorIdentity: 'owner',
    idempotencyKey: 'k-missing',
  }), { outcome: 'not_found', current: null });

  // Stale version while still open
  const stale = store.decisions.resolveDecision({
    decisionId: decision.id,
    expectedVersion: 2,
    action: 'approve',
    channel: 'local_web',
    actorIdentity: 'owner',
    idempotencyKey: 'k-stale',
  });
  assert.equal(stale.outcome, 'stale_version');
  assert.equal(stale.current.version, 1);
  assert.equal(stale.current.status, 'open');

  // Successful resolution
  const resolved = store.decisions.resolveDecision({
    decisionId: decision.id,
    expectedVersion: 1,
    action: 'approve_with_edits',
    optionId: 'opt-custom',
    note: 'Add a regression test note',
    channel: 'local_web',
    actorIdentity: 'loopback-owner',
    channelRef: 'web:req-1',
    idempotencyKey: 'k-win',
    now: 2_000,
  });
  assert.equal(resolved.outcome, 'resolved');
  assert.equal(resolved.decision.status, 'resolved');
  assert.equal(resolved.decision.version, 2);
  assert.equal(resolved.decision.resolutionAction, 'approve_with_edits');
  assert.equal(resolved.decision.resolutionOption, 'opt-custom');
  assert.equal(resolved.decision.resolutionNote, 'Add a regression test note');
  assert.equal(resolved.decision.resolvedChannel, 'local_web');
  assert.equal(resolved.decision.resolvedActor, 'loopback-owner');
  assert.equal(resolved.decision.resolvedRef, 'web:req-1');
  assert.equal(resolved.decision.resolvedAt, 2_000);
  assert.equal(store.decisions.hasOpenDecision(task.id), false);

  // Active delivery transitioned to closing
  const afterResolveDeliveries = store.decisions.listDeliveries(decision.id);
  assert.equal(afterResolveDeliveries[0]?.state, 'closing');

  // Second concurrent submission reports already_resolved
  const duplicate = store.decisions.resolveDecision({
    decisionId: decision.id,
    expectedVersion: 1,
    action: 'reject',
    channel: 'feishu_card',
    actorIdentity: 'ou_owner',
    idempotencyKey: 'k-lose',
  });
  assert.equal(duplicate.outcome, 'already_resolved');
  assert.equal(duplicate.current.status, 'resolved');
  assert.equal(duplicate.current.resolutionAction, 'approve_with_edits');

  // Create another decision and cancel it
  const second = store.decisions.createDecision({
    projectId: 'proj-a',
    businessTaskId: task.id,
    coordinatorId: coord.id,
    kind: 'question',
    title: 'Choose API format',
    summary: 'JSON or YAML?',
    recommendation: 'JSON',
    requestId: 'req-q-1',
    now: 3_000,
  }).decision;
  store.decisions.upsertPendingDelivery({ decisionId: second.id, channel: 'feishu_card', targetKey: 'chat:1:gen:0', now: 3_100 });

  const cancelled = store.decisions.cancelDecision({
    decisionId: second.id,
    reason: 'Superseded by user chat',
    actor: coord.id,
    channel: 'coordinator',
    now: 3_500,
  });
  assert.equal(cancelled.outcome, 'cancelled');
  assert.equal(cancelled.decision.status, 'cancelled');
  assert.equal(cancelled.decision.version, 2);
  assert.equal(cancelled.decision.resolutionNote, 'Superseded by user chat');
  assert.equal(store.decisions.listDeliveries(second.id)[0]?.state, 'closing');
  assert.equal(store.decisions.cancelDecision({ decisionId: second.id }).outcome, 'already_resolved');

  assert.equal(store.decisions.listByBusinessTask(task.id).length, 2);
  assert.equal(store.decisions.listRecent('proj-a', 1).length, 1);
  assert.equal(store.decisions.listRecent('proj-a', 1)[0]?.id, second.id);
});

test('decision delivery lifecycle handles failures, secret sanitization, backoff, and close race cleanly', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-loop-decision-delivery-'));
  const store = new ControlPlaneStore(dir);
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });

  const { coord, task } = seedProjectAndBusinessTask(store, dir);
  const { decision } = store.decisions.createDecision({
    projectId: 'proj-a',
    businessTaskId: task.id,
    coordinatorId: coord.id,
    kind: 'review',
    reviewStage: 'scope',
    title: 'Scope expansion check',
    summary: 'Also refactor helper module.',
    recommendation: 'Approve.',
    requestId: 'req-scope-1',
    now: 1_000,
  });

  const pending = store.decisions.upsertPendingDelivery({
    decisionId: decision.id,
    channel: 'feishu_card',
    targetKey: 'chat:1:gen:0',
    now: 1_100,
  });
  assert.equal(pending.state, 'pending');
  assert.equal(store.decisions.listActionableDeliveries('feishu_card', 1_100).length, 1);

  // Record transient send failure with secret token; verify sanitization and nextRetryAt gating.
  const failed = store.decisions.recordDeliveryFailure({
    decisionId: decision.id,
    channel: 'feishu_card',
    targetKey: 'chat:1:gen:0',
    error: 'HTTP 500 Authorization: Bearer ghp_secret123456',
    nextRetryAt: 5_000,
    now: 1_200,
  });
  assert.equal(failed?.state, 'failed');
  assert.equal(failed?.consecutiveFailures, 1);
  assert.ok(failed?.lastError && !failed.lastError.includes('ghp_secret123456'));
  assert.equal(store.decisions.listActionableDeliveries('feishu_card', 4_999).length, 0);
  assert.equal(store.decisions.listActionableDeliveries('feishu_card', 5_000).length, 1);

  // Simulate race: decision resolves while card send was in flight, then markDeliverySent arrives.
  store.decisions.markDeliveryClosing({ decisionId: decision.id, channel: 'feishu_card', targetKey: 'chat:1:gen:0', now: 5_100 });
  const sentDuringClosing = store.decisions.markDeliverySent({
    decisionId: decision.id,
    channel: 'feishu_card',
    targetKey: 'chat:1:gen:0',
    externalCardId: 'card-race',
    externalMessageId: 'om-race',
    sequence: 1,
    now: 5_200,
  });
  assert.equal(sentDuringClosing?.state, 'closing');
  assert.equal(sentDuringClosing?.externalCardId, 'card-race');
  assert.equal(sentDuringClosing?.externalMessageId, 'om-race');

  // Failure during closing keeps state='closing' so reconciler retries closing, not sending.
  const closingFailed = store.decisions.recordDeliveryFailure({
    decisionId: decision.id,
    channel: 'feishu_card',
    targetKey: 'chat:1:gen:0',
    error: 'rate limit',
    nextRetryAt: 6_000,
    now: 5_300,
  });
  assert.equal(closingFailed?.state, 'closing');
  assert.equal(store.decisions.listActionableDeliveries('feishu_card', 5_999).length, 0);
  assert.equal(store.decisions.listActionableDeliveries('feishu_card', 6_000).length, 1);

  const closed = store.decisions.markDeliveryClosed({
    decisionId: decision.id,
    channel: 'feishu_card',
    targetKey: 'chat:1:gen:0',
    sequence: 2,
    now: 6_100,
  });
  assert.equal(closed?.state, 'closed');
  assert.equal(closed?.sequence, 2);
  assert.equal(store.decisions.listActionableDeliveries('feishu_card', 7_000).length, 0);
});

test('business task trust persistence and resolveDefaultTrustLevel matrix work across restarts', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-loop-trust-'));
  let store = new ControlPlaneStore(dir);
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });

  const { coord } = seedProjectAndBusinessTask(store, dir);

  const issueSource: BusinessSource = {
    kind: 'issue',
    issueId: 'iss-1',
    repository: 'owner/repo',
    number: 101,
    url: 'https://example.test/issues/101',
    title: 'Fix crash',
  };
  const manualSource: BusinessSource = {
    kind: 'manual',
    messageId: 'm-1',
    chatId: 'c-1',
    senderId: 'owner',
    text: 'Check logs',
    attachments: [],
    createdAt: 1_000,
  };
  const receivedGoal: BusinessSource = {
    kind: 'received-goal',
    coordinatorTaskId: coord.id,
    inputId: 'in-1',
    fromTaskId: 'worker-1',
    text: 'Follow up',
    createdAt: 1_000,
  };
  const coordinatorGoal: BusinessSource = {
    kind: 'coordinator-goal',
    coordinatorTaskId: coord.id,
    version: 1,
    key: 'goal-1',
    text: 'Refactor',
    createdAt: 1_000,
  };

  assert.equal(resolveDefaultTrustLevel(DEFAULT_TRUST_POLICY, issueSource, 'bug'), 'auto');
  assert.equal(resolveDefaultTrustLevel(DEFAULT_TRUST_POLICY, issueSource, 'BUG'), 'auto');
  assert.equal(resolveDefaultTrustLevel(DEFAULT_TRUST_POLICY, issueSource, 'Feature'), 'supervised');
  assert.equal(resolveDefaultTrustLevel(DEFAULT_TRUST_POLICY, issueSource, 'docs'), 'supervised');
  assert.equal(resolveDefaultTrustLevel(DEFAULT_TRUST_POLICY, issueSource, null), 'supervised');
  assert.equal(resolveDefaultTrustLevel(DEFAULT_TRUST_POLICY, manualSource), 'supervised');
  assert.equal(resolveDefaultTrustLevel(DEFAULT_TRUST_POLICY, receivedGoal), 'supervised');
  assert.equal(resolveDefaultTrustLevel(DEFAULT_TRUST_POLICY, coordinatorGoal), 'supervised');

  const customPolicy = {
    byTaskType: { Bug: 'auto' as const, Security: 'manual' as const },
    manualDefault: 'manual' as const,
    fallback: 'supervised' as const,
    autoMergeReview: false,
  };
  assert.equal(resolveDefaultTrustLevel(customPolicy, issueSource, 'security'), 'manual');
  assert.equal(resolveDefaultTrustLevel(customPolicy, issueSource, 'BUG'), 'auto');
  assert.equal(resolveDefaultTrustLevel(customPolicy, issueSource, 'unknown'), 'supervised');
  assert.equal(resolveDefaultTrustLevel(customPolicy, manualSource), 'manual');
  assert.equal(resolveDefaultTrustLevel(customPolicy, receivedGoal), 'supervised');

  const initialTrust = resolveDefaultTrustLevel(DEFAULT_TRUST_POLICY, issueSource, 'Bug');
  const created = store.projects.createBusinessTask('proj-a', coord.id, issueSource, {
    trustLevel: initialTrust,
    trustSource: 'project_default',
  });
  assert.equal(created.trustLevel, 'auto');
  assert.equal(created.trustSource, 'project_default');
  assert.equal(created.trustUpdatedAt, null);

  const updated = store.projects.updateBusinessTaskTrust(created.id, 'manual', 'manual_override', 99_999);
  assert.equal(updated.trustLevel, 'manual');
  assert.equal(updated.trustSource, 'manual_override');
  assert.equal(updated.trustUpdatedAt, 99_999);

  store.close();
  store = new ControlPlaneStore(dir);
  const reloaded = store.projects.getBusinessTask('proj-a', created.id);
  assert.equal(reloaded.trustLevel, 'manual');
  assert.equal(reloaded.trustSource, 'manual_override');
  assert.equal(reloaded.trustUpdatedAt, 99_999);

  assert.throws(
    () => store.projects.updateBusinessTaskTrust('business:missing', 'auto', 'manual_override', 100_000),
    /Unknown business task/,
  );
});

test('config.ts parses legacy configs without trust or decisionCards and hot-reloads both cleanly', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-loop-trust-config-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const legacy = configSchema.parse({
    execution: testExecution,
    feishu: { userOpenId: 'owner' },
    projects: [{ id: 'p1', name: 'P1', directory: root, repositories: [] }],
  });
  assert.deepEqual(legacy.projects[0]?.trust, DEFAULT_TRUST_POLICY);
  assert.deepEqual(legacy.feishu.decisionCards, { enabled: true });

  const configPath = join(root, 'config.json');
  await writeFile(configPath, JSON.stringify({
    execution: testExecution,
    feishu: { userOpenId: 'owner' },
    projects: [{ id: 'p1', name: 'P1', directory: '.', repositories: [] }],
  }));
  const target = await loadConfig(configPath);
  assert.deepEqual(target.projects[0]?.trust, DEFAULT_TRUST_POLICY);
  assert.deepEqual(target.feishu.decisionCards, { enabled: true });

  const diagnostics: unknown[] = [];
  const watcher = new ExecutionConfigWatcher(configPath, target, err => diagnostics.push(err));
  watcher.start();
  t.after(() => watcher.close());

  await writeFile(configPath, JSON.stringify({
    execution: testExecution,
    feishu: { userOpenId: 'owner', decisionCards: { enabled: false } },
    projects: [{
      id: 'p1',
      name: 'P1',
      directory: '.',
      repositories: [],
      trust: { byTaskType: { bug: 'manual' }, manualDefault: 'manual', fallback: 'auto', autoMergeReview: false },
    }],
  }));

  for (let attempt = 0; attempt < 100; attempt++) {
    if (target.feishu.decisionCards.enabled === false && target.projects[0]?.trust.manualDefault === 'manual') break;
    await delay(10);
  }
  assert.equal(diagnostics.length, 0);
  assert.equal(target.feishu.decisionCards.enabled, false);
  assert.deepEqual(target.projects[0]?.trust, {
    byTaskType: { bug: 'manual' },
    manualDefault: 'manual',
    fallback: 'auto',
    autoMergeReview: false,
  });

  // Also verify direct applyReloadableConfig reverts to defaults when removed.
  const reverted = configSchema.parse({
    execution: testExecution,
    feishu: { userOpenId: 'owner' },
    projects: [{ id: 'p1', name: 'P1', directory: target.projects[0]!.directory, repositories: [] }],
  });
  applyReloadableConfig(target, reverted);
  assert.equal(target.feishu.decisionCards.enabled, true);
  assert.deepEqual(target.projects[0]?.trust, DEFAULT_TRUST_POLICY);
});

test('decision repository supports structured brief synthesis, validation, fingerprint conflict, and read-only v6 tolerance', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-loop-decision-brief-'));
  const store = new ControlPlaneStore(dir);
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });

  const { coord, task } = seedProjectAndBusinessTask(store, dir);

  const created = store.decisions.createDecision({
    projectId: 'proj-a',
    businessTaskId: task.id,
    coordinatorId: coord.id,
    kind: 'review',
    reviewStage: 'plan',
    title: 'Structured brief review',
    brief: {
      headline: 'Adopt typed decision brief contract.',
      facts: [{ label: 'Schema', value: 'v7', mono: true, tone: 'info' }],
      changes: [{ label: 'Repo', text: 'Persist brief_json' }],
      verification: [{ label: 'Schema check', status: 'pass', detail: '28 tables' }],
      risks: [{ kind: 'side_effect', text: 'Alters decision_interrupts', severity: 'low' }],
      recommendedOptionId: 'opt-yes',
    },
    recommendation: 'Approve brief rollout.',
    escalationReason: 'Schema bump requires review',
    options: [{ id: 'opt-yes', title: 'Approve' }, { id: 'opt-no', title: 'Defer' }],
    requestId: 'req-brief-1',
    now: 5_000,
  });
  assert.equal(created.created, true);
  assert.equal(created.decision.summary, 'Adopt typed decision brief contract.');
  assert.equal(created.decision.escalationReason, 'Schema bump requires review');
  assert.equal(created.decision.brief?.recommendedOptionId, 'opt-yes');

  // Identical replay succeeds; mutated brief or escalationReason rejects.
  const replay = store.decisions.createDecision({
    projectId: 'proj-a',
    businessTaskId: task.id,
    coordinatorId: coord.id,
    kind: 'review',
    reviewStage: 'plan',
    title: 'Structured brief review',
    brief: {
      headline: 'Adopt typed decision brief contract.',
      facts: [{ label: 'Schema', value: 'v7', mono: true, tone: 'info' }],
      changes: [{ label: 'Repo', text: 'Persist brief_json' }],
      verification: [{ label: 'Schema check', status: 'pass', detail: '28 tables' }],
      risks: [{ kind: 'side_effect', text: 'Alters decision_interrupts', severity: 'low' }],
      recommendedOptionId: 'opt-yes',
    },
    recommendation: 'Approve brief rollout.',
    escalationReason: 'Schema bump requires review',
    options: [{ id: 'opt-yes', title: 'Approve' }, { id: 'opt-no', title: 'Defer' }],
    requestId: 'req-brief-1',
  });
  assert.equal(replay.created, false);
  assert.equal(replay.decision.id, created.decision.id);

  assert.throws(() => store.decisions.createDecision({
    projectId: 'proj-a',
    businessTaskId: task.id,
    coordinatorId: coord.id,
    kind: 'review',
    reviewStage: 'plan',
    title: 'Structured brief review',
    brief: { headline: 'Changed headline!' },
    recommendation: 'Approve brief rollout.',
    escalationReason: 'Schema bump requires review',
    options: [{ id: 'opt-yes', title: 'Approve' }, { id: 'opt-no', title: 'Defer' }],
    requestId: 'req-brief-1',
  }), /different content/);

  assert.throws(() => store.decisions.createDecision({
    projectId: 'proj-a',
    businessTaskId: task.id,
    coordinatorId: coord.id,
    kind: 'question',
    title: 'Missing both brief and summary',
    recommendation: 'Should fail',
    requestId: 'req-missing-body',
    replaceExisting: true,
  }), /requires either brief or a non-blank summary/i);

  assert.throws(() => store.decisions.createDecision({
    projectId: 'proj-a',
    businessTaskId: task.id,
    coordinatorId: coord.id,
    kind: 'review',
    title: 'Invalid recommendedOptionId',
    brief: { headline: 'Bad recommendation pointer', recommendedOptionId: 'opt-missing' },
    recommendation: 'Should fail',
    options: [{ id: 'opt-a', title: 'A' }],
    requestId: 'req-bad-opt',
    replaceExisting: true,
  }), /recommendedOptionId/);

  // Read-only v6 DB returns null for escalationReason and brief without crashing.
  const v6Dir = await mkdtemp(join(tmpdir(), 'agent-loop-ro-v6-dec-'));
  let roV6: ControlPlaneStore | null = null;
  t.after(async () => {
    roV6?.close();
    await rm(v6Dir, { recursive: true, force: true });
  });
  const rawV6 = new DatabaseSync(join(v6Dir, 'tasks.sqlite'));
  rawV6.exec('PRAGMA foreign_keys = ON;');
  rawV6.exec(V6_SCHEMA_DDL);
  rawV6.exec('PRAGMA user_version = 6;');
  rawV6.prepare("INSERT INTO projects (id, name, canonical_directory, created_at, updated_at) VALUES ('p6', 'P6', ?, 10, 10)").run(v6Dir);
  rawV6.prepare(`
    INSERT INTO actors (
      id, project_id, source_id, role, context_directory, skill_path,
      lifecycle_status, execution_status, coordinator_prompt, created_at, updated_at
    ) VALUES ('c6', 'p6', 'project:p6', 'coordinator', ?, NULL, 'idle', 'idle', 'Coord', 10, 10)
  `).run(v6Dir);
  rawV6.prepare(`
    INSERT INTO business_tasks (
      id, project_id, coordinator_actor_id, title, source_kind, source_identity, source_json,
      lifecycle_kind, lifecycle_outcome, lifecycle_summary, lifecycle_at, lifecycle_author_actor_id,
      version, created_at, updated_at
    ) VALUES ('bt6', 'p6', 'c6', 'T', 'coordinator-goal', 'k', '{}', 'active', NULL, 'S', 10, 'c6', 1, 10, 10)
  `).run();
  rawV6.prepare(`
    INSERT INTO decision_interrupts (
      id, project_id, business_task_id, coordinator_id, kind, review_stage,
      title, summary, recommendation, options_json, artifacts_json,
      request_id, version, status, created_at, updated_at
    ) VALUES ('d6', 'p6', 'bt6', 'c6', 'question', NULL, 'Q', 'Legacy summary', 'R', '[]', '[]', 'r6', 1, 'open', 10, 10)
  `).run();
  rawV6.close();

  roV6 = new ControlPlaneStore(v6Dir, { readOnly: true });
  assert.equal(roV6.db.dbSchemaVersion, 6);
  const legacyRow = roV6.decisions.getById('d6');
  assert.equal(legacyRow?.escalationReason, null);
  assert.equal(legacyRow?.brief, null);
});
