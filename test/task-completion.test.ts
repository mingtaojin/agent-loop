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

test('manage_worker finish is idempotent, rejects conflicting retries, and records history without touching files', async t => {
  const f = await fixture(t);
  const worker = await dispatchWorker(f.loop, 'Deliver the requested fix.');
  const finishCall = {
    tool: 'manage_worker' as const,
    arguments: {
      action: 'finish' as const,
      requestId: 'complete-1',
      workerTaskId: worker.id,
      outcome: 'delivered' as const,
      summary: 'Fix verified and merged.',
      deliverables: [{ kind: 'pr' as const, label: 'PR #1', ref: 'https://example.com/pr/1', url: 'https://example.com/pr/1' }],
    },
  };
  const first = await f.loop.projectCall(f.coordinatorId, finishCall);
  const second = await f.loop.projectCall(f.coordinatorId, finishCall);
  assert.deepEqual(second, first);
  await assert.rejects(f.loop.projectCall(f.coordinatorId, {
    tool: 'manage_worker',
    arguments: {
      action: 'finish',
      requestId: 'complete-1',
      workerTaskId: worker.id,
      outcome: 'terminated',
      summary: 'Different conclusion.',
      deliverables: [],
    },
  }), /different content/i);
  const ledger = f.loop.store.actors.readCompletion(worker.id);
  assert.equal(ledger.lifecycle.kind, 'completed');
  assert.equal(ledger.lifecycle.outcome, 'delivered');
  assert.equal(ledger.completionHistory.length, 1);
});

test('delivered Worker handles follow-up input without implicit reopen, supports predecessor dispatch, and only reopens explicitly', async t => {
  const f = await fixture(t);
  const worker = await dispatchWorker(f.loop, 'Finish phase one.');
  assert.equal(worker.chatId, null);
  const threadId = f.loop.store.actors.task(worker.id).threadId!;
  f.codex.complete(threadId, 'Done phase one.');
  await f.loop.tick();

  await f.loop.projectCall(f.coordinatorId, {
    tool: 'manage_worker',
    arguments: {
      action: 'finish',
      requestId: 'complete-p1',
      workerTaskId: worker.id,
      outcome: 'delivered',
      summary: 'Phase one complete.',
      deliverables: [{ kind: 'commit', label: 'commit-1', ref: 'commit-1' }],
    },
  });
  assert.equal(f.loop.store.actors.isCompleted(worker.id), true);

  const followUp = z.object({ taskId: z.string() }).parse(await f.loop.projectCall(f.coordinatorId, {
    tool: 'manage_worker',
    arguments: {
      action: 'dispatch',
      requestId: 'phase-two',
      title: 'Execute phase two',
      predecessorWorkerId: worker.id,
      prompt: 'Execute phase two.',
      execution: testExecution.worker,
      newTask: { title: 'Phase two business task', source: { kind: 'manual' } },
    },
  }));
  assert.equal(f.loop.store.actors.readCompletion(followUp.taskId).predecessorTaskId, worker.id);

  // Invariant 4: follow-up input wakes the delivered worker without changing completion_state
  const startsBefore = f.codex.starts.filter(call => call.threadId === threadId).length;
  await instructWorker(f.loop, worker.id, 'followup-msg', 'One more follow-up check on phase one.');
  assert.equal(f.codex.starts.filter(call => call.threadId === threadId).length, startsBefore + 1);
  assert.equal(f.loop.store.actors.isCompleted(worker.id), true);
  assert.equal(f.loop.store.actors.task(worker.id).threadId, threadId);
  assert.equal(f.loop.store.actors.readCompletion(worker.id).completionHistory.length, 1);

  // Only explicit manage_worker(reopen) returns worker to active
  await f.loop.projectCall(f.coordinatorId, {
    tool: 'manage_worker',
    arguments: {
      action: 'reopen',
      requestId: 'explicit-reopen-p1',
      workerTaskId: worker.id,
      reason: 'Need follow-up code change on phase one.',
    },
  });
  assert.equal(f.loop.store.actors.isCompleted(worker.id), false);
  assert.equal(f.loop.store.actors.readCompletion(worker.id).lifecycle.kind, 'active');
  assert.equal(f.loop.store.actors.readCompletion(worker.id).completionHistory.length, 1);
});

test('Workers cannot invoke manage_worker or retired project_action', async t => {
  const f = await fixture(t);
  const worker = await dispatchWorker(f.loop, 'Work.');
  await assert.rejects(f.loop.projectCall(worker.id, {
    tool: 'manage_worker',
    arguments: {
      action: 'finish',
      requestId: 'bad-complete',
      workerTaskId: worker.id,
      outcome: 'delivered',
      summary: 'Self complete.',
      deliverables: [],
    },
  } as never));
  await assert.rejects(f.loop.projectCall(f.coordinatorId, {
    tool: 'project_action',
    arguments: {
      action: 'cleanup_artifacts',
      requestId: 'removed-cleanup',
      taskId: worker.id,
    },
  } as never));
});

test('failed host tool validations leave no stale receipt and manage_worker finish commits atomically', async t => {
  const f = await fixture(t);
  await assert.rejects(
    f.loop.projectCall(f.coordinatorId, {
      tool: 'manage_project_rule',
      arguments: {
        action: 'archive',
        requestId: 'archive-missing-1',
        key: 'nonexistent-rule',
        scope: { kind: 'project' },
      },
    }),
    /does not exist/,
  );
  assert.equal(f.loop.store.projects.receipt('fixture', f.coordinatorId, 'archive-missing-1'), null);

  await assert.rejects(
    f.loop.projectCall(f.coordinatorId, {
      tool: 'manage_worker',
      arguments: {
        action: 'dispatch',
        requestId: 'bad-dispatch-1',
        title: 'Unknown issue work',
        prompt: 'Unknown issue fails before commit',
        execution: testExecution.worker,
        newTask: {
          title: 'Unknown issue task',
          source: { kind: 'issue', issueId: 'missing-issue' },
        },
      },
    }),
    /does not exist/,
  );
  assert.equal(f.loop.store.projects.receipt('fixture', f.coordinatorId, 'bad-dispatch-1'), null);

  const worker = await dispatchWorker(f.loop, 'Atomic finish target');
  const originalSave = f.loop.store.projects.saveReceipt.bind(f.loop.store.projects);
  f.loop.store.projects.saveReceipt = (...args) => {
    originalSave(...args);
    throw new Error('simulated receipt commit failure');
  };
  await assert.rejects(
    f.loop.projectCall(f.coordinatorId, {
      tool: 'manage_worker',
      arguments: {
        action: 'finish',
        requestId: 'atomic-complete-1',
        workerTaskId: worker.id,
        outcome: 'delivered',
        summary: 'Should roll back on receipt error',
        deliverables: [],
      },
    }),
    /simulated receipt commit failure/,
  );
  f.loop.store.projects.saveReceipt = originalSave;
  assert.equal(f.loop.store.actors.isCompleted(worker.id), false);
  assert.equal(f.loop.store.projects.receipt('fixture', f.coordinatorId, 'atomic-complete-1'), null);
});

test('idle finished Workers (delivered and terminated) release their session immediately, keep threadId for follow-up without implicit reopen, and never release coordinator', async t => {
  const f = await fixture(t);
  const coordinatorThreadId = f.loop.store.actors.task(f.coordinatorId).threadId;
  assert.ok(coordinatorThreadId);

  for (const outcome of ['delivered', 'terminated'] as const) {
    const worker = await dispatchWorker(f.loop, `Deliver ${outcome} work.`);
    assert.equal(worker.chatId, null);
    const threadId = f.loop.store.actors.task(worker.id).threadId!;
    f.codex.complete(threadId, `Finished ${outcome}.`);
    await f.loop.tick();
    assert.equal(f.loop.store.actors.task(worker.id).status, 'idle');
    assert.ok(!f.codex.releasedThreads.includes(threadId));

    await f.loop.projectCall(f.coordinatorId, {
      tool: 'manage_worker',
      arguments: {
        action: 'finish',
        requestId: `complete-${outcome}`,
        workerTaskId: worker.id,
        outcome,
        summary: `Marked ${outcome}.`,
        deliverables: [],
      },
    });
    await f.loop.lanes.drain();

    assert.ok(f.codex.releasedThreads.includes(threadId), `${outcome} idle worker must release immediately`);
    assert.equal(f.loop.store.actors.task(worker.id).threadId, threadId);
    assert.ok(!f.codex.releasedThreads.includes(coordinatorThreadId));

    const startsBeforeFollowUp = f.codex.starts.filter(call => call.threadId === threadId).length;
    await instructWorker(f.loop, worker.id, `followup-${outcome}`, `Follow up after ${outcome}.`);
    assert.equal(f.loop.store.actors.isCompleted(worker.id), true);
    assert.equal(f.loop.store.actors.task(worker.id).threadId, threadId);
    assert.equal(f.codex.starts.filter(call => call.threadId === threadId).length, startsBeforeFollowUp + 1);
  }
});

test('running Worker marked finished is not released mid-turn and releases immediately on turn_end', async t => {
  const f = await fixture(t);
  const worker = await dispatchWorker(f.loop, 'Run long task.');
  const running = f.loop.store.actors.task(worker.id);
  const threadId = running.threadId!;
  const turnId = running.turnId!;
  assert.equal(running.executionStatus, 'running');

  await f.loop.projectCall(f.coordinatorId, {
    tool: 'manage_worker',
    arguments: {
      action: 'finish',
      requestId: 'complete-while-running',
      workerTaskId: worker.id,
      outcome: 'delivered',
      summary: 'Complete once turn wraps.',
      deliverables: [],
    },
  });
  await f.loop.lanes.drain();
  assert.ok(!f.codex.releasedThreads.includes(threadId), 'running worker must not release mid-turn');

  f.codex.complete(threadId, 'Turn finished cleanly.');
  f.codex.onEvent?.({
    threadId,
    turnId,
    itemId: null,
    kind: 'turn_end',
    label: '本轮结束',
    text: 'completed',
    createdAt: Date.now(),
  });
  await f.loop.lanes.drain();

  assert.ok(f.codex.releasedThreads.includes(threadId), 'worker must release immediately after turn_end');
  assert.equal(f.loop.store.actors.task(worker.id).executionStatus, 'completed');
  assert.equal(f.loop.store.actors.task(worker.id).status, 'idle');
});

test('transient releaseThread error records diagnostic without faulting finished Worker, retries on tick, and tolerates idempotent retry', async t => {
  const f = await fixture(t);
  const worker = await dispatchWorker(f.loop, 'Finish cleanly.');
  assert.equal(worker.chatId, null);
  const threadId = f.loop.store.actors.task(worker.id).threadId!;
  f.codex.complete(threadId, 'Done.');
  await f.loop.tick();

  f.codex.releaseErrors.set(threadId, new Error('transient session/close timeout'));
  const sentBefore = f.feishu.sent.length;
  const finishCall = {
    tool: 'manage_worker' as const,
    arguments: {
      action: 'finish' as const,
      requestId: 'complete-retry-1',
      workerTaskId: worker.id,
      outcome: 'delivered' as const,
      summary: 'Delivered.',
      deliverables: [{ kind: 'note' as const, label: 'ref-1', ref: 'ref-1' }],
    },
  };
  await f.loop.projectCall(f.coordinatorId, finishCall);
  await f.loop.lanes.drain();

  assert.ok(!f.codex.releasedThreads.includes(threadId));
  assert.equal(f.loop.store.actors.task(worker.id).status, 'idle');
  assert.equal(f.feishu.sent.length, sentBefore, 'transient release failure must not emit failure notice');
  assert.ok(
    f.loop.store.diagnostics().some(entry => entry.scope === worker.id && entry.message.includes('transient session/close timeout')),
  );

  f.codex.releaseErrors.delete(threadId);
  await f.loop.tick();
  assert.deepEqual(f.codex.releasedThreads.filter(id => id === threadId), [threadId]);
  assert.equal(f.loop.store.actors.task(worker.id).status, 'idle');

  await f.loop.tick();
  assert.equal(f.codex.releasedThreads.filter(id => id === threadId).length, 1);

  const diagnosticsBeforeIdempotent = f.loop.store.diagnostics().length;
  await f.loop.projectCall(f.coordinatorId, finishCall);
  await f.loop.lanes.drain();
  assert.equal(f.loop.store.diagnostics().length, diagnosticsBeforeIdempotent);
  assert.equal(f.loop.store.actors.task(worker.id).status, 'idle');
});

test('paused Worker with held continuation input releases session on finish and resumes on same threadId without implicit reopen', async t => {
  const f = await fixture(t);
  const worker = await dispatchWorker(f.loop, 'Initial work.');
  assert.equal(worker.chatId, null);
  const threadId = f.loop.store.actors.task(worker.id).threadId!;
  f.codex.complete(threadId, 'Initial done.');
  await f.loop.tick();
  assert.equal(f.loop.store.actors.task(worker.id).status, 'idle');

  await f.loop.control(worker.id, 'pause');
  f.loop.store.mailbox.receive(worker.id, {
    id: 'held-after-pause',
    chatId: '',
    senderId: 'owner',
    chatType: 'group',
    text: 'Wait until resumed.',
    attachments: [],
    createdAt: Date.now(),
  }, 'user');
  await f.loop.tick();
  assert.equal(f.loop.store.mailbox.input(worker.id, 'held-after-pause')?.status, 'held');

  await f.loop.projectCall(f.coordinatorId, {
    tool: 'manage_worker',
    arguments: {
      action: 'finish',
      requestId: 'complete-paused-held',
      workerTaskId: worker.id,
      outcome: 'terminated',
      summary: 'Terminated while paused.',
      deliverables: [],
    },
  });
  await f.loop.lanes.drain();

  assert.ok(f.codex.releasedThreads.includes(threadId), 'paused finished worker with held input must release immediately');
  assert.equal(f.loop.store.actors.isCompleted(worker.id), true);

  const startsBeforeResume = f.codex.starts.filter(call => call.threadId === threadId).length;
  await f.loop.control(worker.id, 'resume');
  assert.equal(f.loop.store.actors.isCompleted(worker.id), true);
  assert.equal(f.loop.store.mailbox.input(worker.id, 'held-after-pause')?.status, 'delivered');
  assert.equal(f.codex.starts.filter(call => call.threadId === threadId).length, startsBeforeResume + 1);
});
