import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { coordinatorToolCallSchema } from '../src/tools.js';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test, type TestContext } from 'node:test';
import { configSchema } from '../src/config.js';
import { ControlPlaneRuntime } from '../src/control/runtime.js';
import { boundWorkerProfile, workerCapabilityFromProfile, type ExecutionProfile } from '../src/execution.js';
import { CodexFake, FeishuFake, GitHubFake } from './fakes.js';
import { instructWorker } from './coordinated-runtime.js';
import type { ExecutionPort } from '../src/ports.js';
import { ControlPlaneStore } from '../src/storage/index.js';

const workerA: ExecutionProfile = { backend: 'codex', model: 'worker-a', reasoningEffort: 'high' };
const workerB: ExecutionProfile = { backend: 'codex', model: 'worker-b', reasoningEffort: 'medium' };
const coordinator: ExecutionProfile = { backend: 'codex', model: 'coordinator', reasoningEffort: 'low' };

class IdentityCodex extends CodexFake {
  readonly observations: { threadId: string; model?: string; reasoningEffort?: string }[] = [];
  override async inspect(...args: Parameters<ExecutionPort['inspect']>) {
    const [threadId, _instructions, model, reasoningEffort] = args;
    this.observations.push({ threadId, model, reasoningEffort });
    return super.inspect(threadId);
  }
  override async activity(...args: Parameters<ExecutionPort['activity']>) {
    const [threadId, _instructions, model, reasoningEffort] = args;
    this.observations.push({ threadId, model, reasoningEffort });
    return super.activity(...args);
  }
}

async function fixture(t: TestContext, profiles = [workerA, workerB]) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agent-worker-identity-')));
  const config = configSchema.parse({
    dataDir: root,
    execution: { coordinator, worker: profiles },
    feishu: { userOpenId: 'owner' },
    projects: [{ id: 'app', name: 'Application', directory: root, repositories: [] }],
  });
  const codex = new IdentityCodex();
  const ports = { github: new GitHubFake(), feishu: new FeishuFake(), codex };
  let loop = new ControlPlaneRuntime(config, ports, new ControlPlaneStore(root));
  t.after(async () => { await loop.close(); await rm(root, { recursive: true, force: true }); });
  await loop.collect(); await loop.tick();
  const project = loop.store.projects.project('app');
  assert.ok(project);
  const coordinatorTask = loop.store.actors.task(project.coordinatorTaskId);
  return { root, config, get loop() { return loop; }, codex, coordinatorTask,
    async restart() { await loop.close(); loop = new ControlPlaneRuntime(config, ports, new ControlPlaneStore(root)); await loop.recover(); } };
}

async function dispatch(f: Awaited<ReturnType<typeof fixture>>, execution?: ExecutionProfile) {
  const call = {
    tool: 'manage_worker' as const,
    arguments: {
      action: 'dispatch' as const,
      requestId: `dispatch-${randomUUID()}`,
      title: 'Preserve execution identity',
      prompt: 'Preserve the selected execution identity.',
      newTask: { title: 'Preserve execution identity', source: { kind: 'manual' } },
      ...(execution ? { execution } : {}),
    },
  };
  const result = await f.loop.projectCall(f.coordinatorTask.id, coordinatorToolCallSchema.parse(call));
  await f.loop.lanes.drain();
  await f.loop.tick();
  return f.loop.store.actors.task(z.object({ taskId: z.string() }).parse(result).taskId);
}

test('worker dispatch accepts only complete allowlisted execution profiles', async t => {
  const f = await fixture(t);
  const worker = await dispatch(f, workerB);
  assert.deepEqual(worker.workerExecution ? boundWorkerProfile(worker.workerExecution) : null, workerB);
  assert.equal(f.codex.created.at(-1)?.model, workerB.model);
  await assert.rejects(dispatch(f, { ...workerA, model: workerB.model }), /outside the configured allowlist/);
  await assert.rejects(dispatch(f), /execution/);
});

test('a saved Worker identity survives allowlist deletion and restart', async t => {
  const f = await fixture(t);
  const worker = await dispatch(f, workerB);
  const created = f.codex.created.length;
  f.config.execution.worker = [workerA];
  await f.restart(); await f.loop.tick();
  const restored = f.loop.store.actors.task(worker.id);
  assert.deepEqual(restored.workerExecution ? boundWorkerProfile(restored.workerExecution) : null, workerB);
  assert.equal(f.codex.created.length, created);
  const calls = f.codex.observations.filter(call => call.threadId === worker.threadId);
  assert.ok(calls.length > 0);
  assert.ok(calls.every(call => call.model === workerB.model && call.reasoningEffort === workerB.reasoningEffort));
});

test('saved execution identity cannot be changed or deleted through task persistence', async t => {
  const f = await fixture(t);
  const worker = await dispatch(f, workerA);
  assert.ok(worker.workerExecution);
  await assert.rejects(f.loop.projectCall(f.coordinatorTask.id, {
    tool: 'manage_worker',
    arguments: {
      action: 'dispatch',
      requestId: worker.workerExecution.source.kind === 'dispatch' ? worker.workerExecution.source.requestId : 'unexpected',
      title: 'Preserve execution identity',
      prompt: 'Preserve the selected execution identity.',
      execution: workerB,
      newTask: { title: 'Preserve execution identity', source: { kind: 'manual' } },
    },
  }), /different content/);
  const changed = structuredClone(worker);
  changed.workerExecution!.capability = workerCapabilityFromProfile(workerB);
  assert.throws(() => f.loop.store.actors.saveTask(changed), /immutable/);
  delete changed.workerExecution;
  assert.throws(() => f.loop.store.actors.saveTask(changed), /immutable/);
  assert.deepEqual(f.loop.store.actors.task(worker.id).workerExecution, worker.workerExecution);
});

test('missing explicit selection rejects even a one-entry allowlist', async t => {
  const f = await fixture(t, [workerA]);
  await assert.rejects(dispatch(f), /execution/);
});

test('duplicate Worker allowlist entries are rejected at the config boundary', () => {
  const result = configSchema.safeParse({ execution: { coordinator, worker: [workerA, workerA] }, feishu: { userOpenId: 'owner' } });
  assert.equal(result.success, false);
});

test('saved Worker pair remains fixed across multiple turns, pause and explicit migration', async t => {
  const f = await fixture(t);
  const worker = await dispatch(f, workerB);
  assert.ok(worker.threadId);
  assert.equal(worker.chatId, null);
  f.config.execution.worker = [workerA];
  f.codex.complete(worker.threadId, null); await f.loop.tick();
  await instructWorker(f.loop, worker.id, 'second-turn', 'Continue the same task.');
  assert.equal(f.codex.starts.filter(call => call.threadId === worker.threadId).length, 2);
  await f.loop.control(worker.id, 'pause');
  await f.loop.migrateExecution({ taskId: worker.id, targetProfile: workerA, requestId: 'explicit-migrate-1', actor: 'operator:test' });
  await f.loop.control(worker.id, 'resume'); await f.loop.tick();
  const migrated = f.loop.store.actors.task(worker.id);
  assert.notEqual(migrated.threadId, worker.threadId);
  assert.deepEqual(migrated.workerExecution ? boundWorkerProfile(migrated.workerExecution) : null, workerA);
  assert.equal(migrated.workerExecution?.source.kind, 'dispatch');
  assert.equal(migrated.workerExecution?.migrations?.length, 1);
  assert.equal(f.codex.created.at(-1)?.model, workerA.model);
  assert.equal(f.codex.created.at(-1)?.reasoningEffort, workerA.reasoningEffort);
});

test('dispatch receipt failure rolls back atomically and committed retries preserve the accepted pair after allowlist deletion', async t => {
  const f = await fixture(t);
  const call = {
    tool: 'manage_worker' as const,
    arguments: {
      action: 'dispatch' as const,
      requestId: 'atomic-receipt',
      title: 'Preserve accepted work',
      prompt: 'Preserve accepted work.',
      execution: workerB,
      newTask: { title: 'Preserve accepted work', source: { kind: 'manual' as const } },
    },
  };
  t.mock.method(f.loop.store.projects, 'saveReceipt', () => { throw new Error('Receipt write failed after acceptance'); }, { times: 1 });
  await assert.rejects(f.loop.projectCall(f.coordinatorTask.id, call), /Receipt write failed/);
  assert.equal(f.loop.tasks().filter(task => f.loop.store.projects.membership(task.id)?.role === 'worker').length, 0);

  const rawFirstReceipt = await f.loop.projectCall(f.coordinatorTask.id, call);
  const firstReceipt = z.object({ taskId: z.string(), businessTaskId: z.string() }).parse(rawFirstReceipt);
  await f.loop.lanes.drain();
  const accepted = f.loop.store.actors.task(firstReceipt.taskId);
  f.config.execution.worker = [workerA];
  await f.restart();
  assert.deepEqual(await f.loop.projectCall(f.coordinatorTask.id, call), rawFirstReceipt);
  const acceptedExec = f.loop.store.actors.task(accepted.id).workerExecution;
  assert.deepEqual(acceptedExec ? boundWorkerProfile(acceptedExec) : null, workerB);
  assert.equal(f.loop.tasks().filter(task => f.loop.store.projects.membership(task.id)?.role === 'worker').length, 1);
});
