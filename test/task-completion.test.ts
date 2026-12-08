import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test, type TestContext } from 'node:test';
import { z } from 'zod';
import { configSchema } from '../src/config.js';
import { ControlPlaneRuntime } from '../src/control/runtime.js';
import { CodexFake, FeishuFake, GitHubFake } from './fakes.js';
import { testExecution } from './test-config.js';
import { dispatchWorker, instructWorker, testProject } from './coordinated-runtime.js';

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'agent-completion-'));
  const config = configSchema.parse({ execution: testExecution, dataDir: root, projects: [testProject(root)], feishu: { userOpenId: 'owner' } });
  const codex = new CodexFake(), feishu = new FeishuFake(), github = new GitHubFake();
  const loop = new ControlPlaneRuntime(config, { codex, feishu, github });
  t.after(async () => { await loop.close(); await rm(root, { recursive: true, force: true }); });
  await loop.projects.ensure();
  await loop.tick();
  const coordinatorId = loop.store.projects.project('fixture')!.coordinatorTaskId;
  return { root, loop, codex, feishu, coordinatorId };
}

test('complete_task is idempotent, rejects conflicting retries, and records history without touching files', async t => {
  const f = await fixture(t);
  const worker = await dispatchWorker(f.loop, 'Deliver the requested fix.');
  const first = await f.loop.projectAction(f.coordinatorId, {
    action: 'complete_task',
    requestId: 'complete-1',
    taskId: worker.id,
    outcome: 'delivered',
    summary: 'Fix verified and merged.',
    deliveryReferences: ['https://example.com/pr/1'],
  });
  const second = await f.loop.projectAction(f.coordinatorId, {
    action: 'complete_task',
    requestId: 'complete-1',
    taskId: worker.id,
    outcome: 'delivered',
    summary: 'Fix verified and merged.',
    deliveryReferences: ['https://example.com/pr/1'],
  });
  assert.deepEqual(second, first);
  await assert.rejects(f.loop.projectAction(f.coordinatorId, {
    action: 'complete_task',
    requestId: 'complete-1',
    taskId: worker.id,
    outcome: 'terminated',
    summary: 'Different conclusion.',
    deliveryReferences: [],
  }), /different content/i);
  const ledger = f.loop.store.actors.readCompletion(worker.id);
  assert.equal(ledger.lifecycle.kind, 'completed');
  assert.equal(ledger.lifecycle.outcome, 'delivered');
  assert.equal(ledger.completionHistory.length, 1);
});

test('completed Worker reopens automatically on continuation input and supports predecessor dispatch', async t => {
  const f = await fixture(t);
  const worker = await dispatchWorker(f.loop, 'Finish phase one.', { openGroup: true });
  const threadId = f.loop.store.actors.task(worker.id).threadId!;
  f.codex.complete(threadId, 'Done phase one.');
  await f.loop.tick();

  await f.loop.projectAction(f.coordinatorId, {
    action: 'complete_task',
    requestId: 'complete-p1',
    taskId: worker.id,
    outcome: 'delivered',
    summary: 'Phase one complete.',
    deliveryReferences: ['commit-1'],
  });
  assert.equal(f.loop.store.actors.isCompleted(worker.id), true);

  const followUp = z.object({ taskId: z.string() }).parse(await f.loop.projectAction(f.coordinatorId, {
    action: 'dispatch',
    requestId: 'phase-two',
    predecessorTaskId: worker.id,
    prompt: 'Execute phase two.',
    role: 'worker',
    execution: testExecution.worker,
  }));
  assert.equal(f.loop.store.actors.readCompletion(followUp.taskId).predecessorTaskId, worker.id);

  await instructWorker(f.loop, worker.id, 'reopen-msg', 'One more follow-up check on phase one.');
  assert.equal(f.loop.store.actors.isCompleted(worker.id), false);
  assert.equal(f.loop.store.actors.task(worker.id).threadId, threadId);
  assert.equal(f.loop.store.actors.readCompletion(worker.id).completionHistory.length, 1);
});

test('Workers cannot invoke complete_task or cleanup_artifacts', async t => {
  const f = await fixture(t);
  const worker = await dispatchWorker(f.loop, 'Work.');
  await assert.rejects(f.loop.projectAction(worker.id, {
    action: 'complete_task',
    requestId: 'bad-complete',
    taskId: worker.id,
    outcome: 'delivered',
    summary: 'Self complete.',
    deliveryReferences: [],
  } as never));
  await assert.rejects(f.loop.projectAction(f.coordinatorId, {
    action: 'cleanup_artifacts',
    requestId: 'removed-cleanup',
    taskId: worker.id,
  } as never));
});

test('local project actions leave no stale intent on validation failure and commit complete_task atomically', async t => {
  const f = await fixture(t);
  await assert.rejects(
    f.loop.projectAction(f.coordinatorId, {
      action: 'record',
      requestId: 'rec-conflict-1',
      key: 'decision',
      text: 'Wrong version write',
      expectedVersion: 99,
    }),
    /version conflict/,
  );
  assert.equal(f.loop.store.projects.receipt('fixture', f.coordinatorId, 'rec-conflict-1'), null);

  await assert.rejects(
    f.loop.projectAction(f.coordinatorId, {
      action: 'dispatch',
      requestId: 'bad-dispatch-1',
      role: 'worker',
      prompt: 'Unknown issue fails before intent',
      issueId: 'missing-issue',
      execution: testExecution.worker,
    }),
    /Issue is not owned/,
  );
  assert.equal(f.loop.store.projects.receipt('fixture', f.coordinatorId, 'bad-dispatch-1'), null);

  const worker = await dispatchWorker(f.loop, 'Atomic complete target');
  const originalSave = f.loop.store.projects.saveReceipt.bind(f.loop.store.projects);
  f.loop.store.projects.saveReceipt = (...args) => {
    originalSave(...args);
    throw new Error('simulated receipt commit failure');
  };
  await assert.rejects(
    f.loop.projectAction(f.coordinatorId, {
      action: 'complete_task',
      requestId: 'atomic-complete-1',
      taskId: worker.id,
      outcome: 'delivered',
      summary: 'Should roll back on receipt error',
      deliveryReferences: [],
    }),
    /simulated receipt commit failure/,
  );
  f.loop.store.projects.saveReceipt = originalSave;
  assert.equal(f.loop.store.actors.isCompleted(worker.id), false);
  assert.equal(f.loop.store.projects.receipt('fixture', f.coordinatorId, 'atomic-complete-1'), null);
});
