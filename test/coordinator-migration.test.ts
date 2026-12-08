import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { configSchema } from '../src/config.js';
import { ControlPlaneRuntime } from '../src/control/runtime.js';
import { CodexFake, FeishuFake, GitHubFake } from './fakes.js';
import { testExecution } from './test-config.js';

test('Coordinator migrate-execution archives old thread, preserves NULL actor execution columns, enforces idempotency, and resumes on target AGY backend', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-loop-coord-migrate-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const codexProfile = testExecution.coordinator;
  const agyProfile = { backend: 'agy' as const, model: 'MODEL_PLACEHOLDER_M37', reasoningEffort: 'high' as const };
  const makeConfig = (coordinatorProfile: typeof codexProfile | typeof agyProfile) => configSchema.parse({
    execution: {
      coordinator: coordinatorProfile,
      worker: [testExecution.worker, agyProfile],
    },
    dataDir: root,
    feishu: { userOpenId: 'owner' },
    recovery: { maxAttempts: 2, retryDelayMs: 1 },
    projects: [{ id: 'mig', name: 'Coordinator migration', directory: root, repositories: [] }],
  });

  const github = new GitHubFake();
  const feishu = new FeishuFake();
  const codex = new CodexFake();
  const agy = new CodexFake();
  const agyCreate = agy.createThread.bind(agy);
  agy.createThread = async input => {
    const rawId = await agyCreate(input);
    const agyId = `agy-${rawId}`;
    const snap = agy.threads.get(rawId)!;
    agy.threads.delete(rawId);
    snap.threadId = agyId;
    agy.threads.set(agyId, snap);
    return agyId;
  };

  let loop = new ControlPlaneRuntime(makeConfig(codexProfile), { github, feishu, codex, agy });
  t.after(async () => { await loop.close(); });

  await loop.projects.ensure();
  await loop.tick();
  const coordinatorId = loop.store.projects.project('mig')!.coordinatorTaskId;
  const initialCoordinator = loop.store.actors.task(coordinatorId);
  assert.ok(initialCoordinator.threadId);
  assert.equal(initialCoordinator.threadBackend, 'codex');
  const oldThreadId = initialCoordinator.threadId;

  await loop.control(coordinatorId, 'pause');
  await loop.close();

  loop = new ControlPlaneRuntime(makeConfig(agyProfile), { github, feishu, codex, agy });

  await assert.rejects(
    () => loop.migrateExecution({
      taskId: coordinatorId,
      targetProfile: codexProfile,
      requestId: 'coord-mig-wrong-profile',
      actor: 'operator:test',
    }),
    /Target execution profile must match the configured coordinator profile/,
  );

  const receipt1 = await loop.migrateExecution({
    taskId: coordinatorId,
    targetProfile: agyProfile,
    requestId: 'coord-mig-1',
    actor: 'operator:test',
    reason: 'Switch coordinator backend to AGY',
  });
  assert.equal(receipt1.taskId, coordinatorId);
  assert.equal(receipt1.previousThreadId, oldThreadId);
  assert.equal(receipt1.previousThreadBackend, 'codex');
  assert.equal(receipt1.fromProfile, null);
  assert.deepEqual(receipt1.toProfile, agyProfile);
  assert.equal(receipt1.generation, 1);

  const replay = await loop.migrateExecution({
    taskId: coordinatorId,
    targetProfile: agyProfile,
    requestId: 'coord-mig-1',
    actor: 'operator:test',
    reason: 'Switch coordinator backend to AGY',
  });
  assert.deepEqual(replay, receipt1);

  await assert.rejects(
    () => loop.migrateExecution({
      taskId: coordinatorId,
      targetProfile: agyProfile,
      requestId: 'coord-mig-1',
      actor: 'operator:test',
      forceOfflineAbandon: true,
    }),
    /Migration request ID already used with different parameters/,
  );

  const actorRow = loop.store.db.prepare(
    'SELECT role, thread_id, thread_backend, session_generation, execution_backend, execution_model, execution_effort FROM actors WHERE id = ?',
  ).get(coordinatorId) as {
    role: string;
    thread_id: string | null;
    thread_backend: string | null;
    session_generation: number;
    execution_backend: string | null;
    execution_model: string | null;
    execution_effort: string | null;
  };
  assert.equal(actorRow.role, 'coordinator');
  assert.equal(actorRow.thread_id, null);
  assert.equal(actorRow.thread_backend, null);
  assert.equal(actorRow.session_generation, 1);
  assert.equal(actorRow.execution_backend, null);
  assert.equal(actorRow.execution_model, null);
  assert.equal(actorRow.execution_effort, null);

  const archived = loop.store.actors.archivedThread(oldThreadId);
  assert.ok(archived);
  assert.equal(archived.actorId, coordinatorId);
  assert.equal(archived.backend, 'codex');
  assert.equal(archived.archiveReason, 'execution_migration');

  const savedMigration = loop.store.actors.findMigration(coordinatorId, 'coord-mig-1');
  assert.ok(savedMigration);
  assert.deepEqual(savedMigration.toProfile, agyProfile);
  assert.equal(savedMigration.fromProfile, null);

  await loop.control(coordinatorId, 'resume');
  await loop.tick();

  const resumed = loop.store.actors.task(coordinatorId);
  assert.ok(resumed.threadId);
  assert.notEqual(resumed.threadId, oldThreadId);
  assert.equal(resumed.threadBackend, 'agy');
  assert.equal(agy.created.length, 1);
  assert.equal(agy.starts.length, 1);
  assert.match(JSON.stringify(agy.starts[0]?.input ?? []), /Execution backend migration context/);
});
