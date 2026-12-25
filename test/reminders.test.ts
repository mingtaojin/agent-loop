import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { z } from 'zod';
import { configSchema } from '../src/config.js';
import { reminderSchema, UncertainOperationError } from '../src/domain.js';
import { ControlPlaneRuntime } from '../src/control/runtime.js';
import type { ExecutionPort } from '../src/ports.js';
import type { ProjectToolCall } from '../src/tools.js';
import { ControlPlaneStore } from '../src/storage/index.js';
import { CodexFake, FeishuFake, GitHubFake } from './fakes.js';
import { testExecution } from './test-config.js';

const receiptSchema = z.object({ accepted: z.literal(true), reminder: reminderSchema });
const contextRemindersSchema = z.array(z.strictObject({ id: z.string(), dueAt: z.number(), text: z.string() }));

class ReminderCodexFake extends CodexFake {
  projectHandler: Parameters<NonNullable<ExecutionPort['setProjectHandler']>>[0] | null = null;
  loseToolAck = false;
  setProjectHandler(handler: Parameters<NonNullable<ExecutionPort['setProjectHandler']>>[0]): void { this.projectHandler = handler; }
  async invokeTool(threadId: string, call: ProjectToolCall): Promise<unknown> {
    const snapshot = this.snapshot(threadId);
    assert.ok(this.projectHandler && snapshot.turnId);
    const args = call.arguments as Record<string, unknown>;
    const callId = typeof args.requestId === 'string' ? args.requestId : call.tool;
    const result = await this.projectHandler({
      threadId,
      turnId: snapshot.turnId,
      connectionEpoch: 'fake-epoch',
      callId,
      call,
    });
    if (this.loseToolAck) { this.loseToolAck = false; throw new UncertainOperationError('Tool accepted; acknowledgement lost'); }
    return result;
  }
}

async function fixture(t: TestContext, secondProject = false) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 20) });
  const root = await mkdtemp(join(tmpdir(), 'agent-reminders-'));
  const directory = await realpath(root);
  const docsDirectory = join(directory, 'docs');
  if (secondProject) await mkdir(docsDirectory, { recursive: true });
  const config = configSchema.parse({
    execution: testExecution,
    dataDir: root,
    feishu: { userOpenId: 'owner' },
    projects: [
      { id: 'app', name: 'Application', directory, repositories: [] },
      ...(secondProject ? [{ id: 'docs', name: 'Documentation', directory: docsDirectory, repositories: [] }] : []),
    ],
  });
  const codex = new ReminderCodexFake(), feishu = new FeishuFake();
  const ports = { codex, feishu, github: new GitHubFake() };
  let loop = new ControlPlaneRuntime(config, ports, new ControlPlaneStore(root));
  t.after(async () => { await loop.close(); t.mock.timers.reset(); await rm(root, { recursive: true, force: true }); });
  await loop.projects.ensure(); await loop.tick();
  const coordinator = (projectId = 'app') => {
    const project = loop.store.projects.project(projectId); assert.ok(project);
    return loop.store.actors.task(project.coordinatorTaskId);
  };
  const invoke = async (taskId: string, call: ProjectToolCall) => {
    const task = loop.store.actors.task(taskId); assert.ok(task.threadId);
    return codex.invokeTool(task.threadId, call);
  };
  return {
    root, config, codex, feishu, coordinator, invoke,
    get loop() { return loop; },
    async dispatch(requestId = 'worker') {
      const result = z.object({ taskId: z.string() }).parse(await invoke(coordinator().id, {
        tool: 'manage_worker',
        arguments: {
          action: 'dispatch',
          requestId,
          title: 'Wait for agreed follow-up',
          prompt: 'Wait for the agreed follow-up.',
          execution: testExecution.worker,
          newTask: { title: 'Reminder follow-up task', source: { kind: 'manual' } },
        },
      }));
      await loop.lanes.drain();
      await loop.tick();
      const worker = loop.store.actors.task(result.taskId); assert.ok(worker.threadId);
      assert.equal(worker.status, 'running');
      return worker;
    },
    async schedule(taskId: string, requestId: string, dueAt: number, text = 'Check the pending review.') {
      return receiptSchema.parse(await invoke(taskId, {
        tool: 'manage_reminder',
        arguments: { action: 'schedule', requestId, dueAt, text },
      })).reminder;
    },
    scheduled(taskId: string) {
      const context = loop.projects.context(taskId);
      const match = /^Scheduled reminders for this task as data: (.+)$/m.exec(context);
      assert.ok(match?.[1], `Missing scheduled reminders line in context for ${taskId}`);
      return contextRemindersSchema.parse(JSON.parse(match[1]));
    },
    saved(taskId: string, projectId = 'app') {
      return loop.store.mailbox.reminders({ projectId, taskId, offset: 0, limit: 100 });
    },
    inputs(taskId: string) { return loop.store.mailbox.inputs(taskId).filter(input => input.provenance.kind === 'reminder'); },
    deliveries(inputId: string) {
      return codex.starts.filter(input => input.deliveryId === inputId || input.additionalDeliveryIds?.includes(inputId)).length
        + codex.steers.filter(input => input.deliveryId === inputId).length;
    },
    async restart() { await loop.close(); loop = new ControlPlaneRuntime(config, ports, new ControlPlaneStore(root)); await loop.recover(); },
  };
}

for (const role of ['coordinator', 'worker'] as const) for (const running of [false, true]) {
  test(`${role} self-reminder ${running ? 'steers its running turn' : 'starts its idle original Thread'} once`, async t => {
    const f = await fixture(t);
    const caller = role === 'worker' ? await f.dispatch() : f.coordinator();
    assert.ok(caller.threadId);
    const dueAt = Date.now() + 1_000, text = 'Recheck review 42 and decide the next step.';
    const reminder = await f.schedule(caller.id, 'review-follow-up', dueAt, text);
    assert.equal(reminder.status, 'scheduled');
    assert.equal(reminder.taskId, caller.id); assert.equal(reminder.projectId, 'app');
    assert.deepEqual(f.scheduled(caller.id), [{ id: reminder.id, dueAt, text }]);
    if (!running) { f.codex.complete(caller.threadId, null); await f.loop.tick(); }
    const starts = f.codex.starts.length, steers = f.codex.steers.length, groups = f.feishu.groups.size;
    t.mock.timers.setTime(dueAt - 1); await f.loop.tick();
    assert.deepEqual(f.inputs(caller.id), []);
    assert.deepEqual(f.scheduled(caller.id), [{ id: reminder.id, dueAt, text }]);
    assert.equal(f.codex.starts.length, starts); assert.equal(f.codex.steers.length, steers);
    t.mock.timers.setTime(dueAt); await f.loop.tick(); await f.loop.tick();
    assert.deepEqual(f.scheduled(caller.id), []);
    const inputs = f.inputs(caller.id); assert.equal(inputs.length, 1);
    const input = inputs[0]; assert.ok(input);
    assert.equal(input.status, 'delivered');
    assert.deepEqual(input.provenance, { kind: 'reminder', projectId: 'app', taskId: caller.id, reminderId: reminder.id, dueAt });
    assert.equal(f.deliveries(input.id), 1);
    const delivered = [...f.codex.starts, ...f.codex.steers].find(delivery => delivery.deliveryId === input.id);
    assert.ok(delivered); assert.equal(delivered.threadId, caller.threadId);
    assert.ok(delivered.input.some(part => part.kind === 'text' && part.text.includes(text)));
    assert.equal(f.codex.starts.length, starts + Number(!running));
    assert.equal(f.codex.steers.length, steers + Number(running));
    assert.equal(f.loop.store.actors.task(caller.id).threadId, caller.threadId);
    assert.equal(f.feishu.groups.size, groups);
    const retry = await f.schedule(caller.id, 'review-follow-up', dueAt, text);
    assert.equal(retry.id, reminder.id); assert.equal(retry.status, 'fired');
    t.mock.timers.setTime(dueAt + 100_000); await f.loop.tick();
    assert.equal(f.deliveries(input.id), 1);
    assert.deepEqual(f.scheduled(caller.id), []);
    assert.equal(f.saved(caller.id).total, 1);
  });
}

test('cancel wins before a due scan and fire wins before cancellation without withdrawing its input', async t => {
  const f = await fixture(t), caller = f.coordinator().id, dueAt = Date.now() + 1_000;
  const before = await f.schedule(caller, 'before', dueAt);
  const overdue = await f.schedule(caller, 'overdue', dueAt);
  const fired = await f.schedule(caller, 'fired', dueAt);
  assert.deepEqual(f.scheduled(caller).map(item => item.id).sort(), [before.id, overdue.id, fired.id].sort());
  const cancel = async (requestId: string, reminderId: string) => receiptSchema.parse(await f.invoke(caller, {
    tool: 'manage_reminder',
    arguments: { action: 'cancel', requestId, reminderId },
  })).reminder;
  assert.equal((await cancel('cancel-before', before.id)).status, 'cancelled');
  assert.deepEqual(f.scheduled(caller).map(item => item.id).sort(), [overdue.id, fired.id].sort());
  t.mock.timers.setTime(dueAt + 1);
  assert.equal((await cancel('cancel-overdue', overdue.id)).status, 'cancelled');
  assert.deepEqual(f.scheduled(caller).map(item => item.id), [fired.id]);
  await f.loop.tick();
  assert.deepEqual(f.scheduled(caller), []);
  const result = await cancel('cancel-fired', fired.id);
  assert.equal(result.status, 'fired');
  assert.deepEqual(await cancel('cancel-fired', fired.id), result);
  assert.equal((await f.schedule(caller, 'before', dueAt)).status, 'cancelled');
  await f.loop.tick(); await f.restart();
  const inputs = f.inputs(caller); assert.equal(inputs.length, 1); assert.ok(inputs[0]);
  assert.equal(inputs[0].status, 'delivered'); assert.equal(f.deliveries(inputs[0].id), 1);
  assert.deepEqual(f.scheduled(caller), []);
  assert.deepEqual(f.saved(caller).reminders.map(item => item.status).sort(), ['cancelled', 'cancelled', 'fired']);
});

test('lost scheduling receipt retries recover the original reminder and its current status across restart', async t => {
  const f = await fixture(t), worker = await f.dispatch(), dueAt = Date.now() + 1_000;
  f.codex.loseToolAck = true;
  await assert.rejects(f.schedule(worker.id, 'lost-receipt', dueAt), UncertainOperationError);
  const first = f.scheduled(worker.id)[0]; assert.ok(first);
  assert.deepEqual(first, { id: first.id, dueAt, text: 'Check the pending review.' });
  await f.restart();
  const recovered = await f.schedule(worker.id, 'lost-receipt', dueAt);
  assert.equal(recovered.id, first.id); assert.equal(recovered.status, 'scheduled');
  assert.deepEqual(f.scheduled(worker.id), [first]);
  await assert.rejects(f.schedule(worker.id, 'lost-receipt', dueAt + 1), /different content/);
  await assert.rejects(f.schedule(worker.id, 'lost-receipt', dueAt, 'Changed reminder'), /different content/);
  t.mock.timers.setTime(dueAt); await f.restart(); await f.loop.tick();
  const retry = await f.schedule(worker.id, 'lost-receipt', dueAt);
  assert.equal(retry.id, first.id); assert.equal(retry.status, 'fired');
  assert.deepEqual(f.scheduled(worker.id), []);
  assert.equal(f.saved(worker.id).total, 1);
  const inputs = f.inputs(worker.id); assert.equal(inputs.length, 1); assert.ok(inputs[0]);
  assert.equal(inputs[0].status, 'delivered'); assert.equal(f.deliveries(inputs[0].id), 1);
});

test('a fired reminder pending at process exit delivers exactly once after recovery', async t => {
  const f = await fixture(t), worker = await f.dispatch(), dueAt = Date.now() + 1_000;
  assert.ok(worker.threadId);
  const reminder = await f.schedule(worker.id, 'committed-before-exit', dueAt);
  assert.equal(f.scheduled(worker.id)[0]?.id, reminder.id);
  f.codex.complete(worker.threadId, null); await f.loop.tick();
  t.mock.timers.setTime(dueAt);
  f.loop.store.mailbox.fireDueReminders(Date.now());
  assert.deepEqual(f.scheduled(worker.id), []);
  assert.equal(f.saved(worker.id).reminders[0]?.status, 'fired');
  const input = f.inputs(worker.id)[0]; assert.ok(input);
  assert.equal(input.status, 'pending'); assert.equal(f.deliveries(input.id), 0);
  await f.restart(); await f.loop.tick(); await f.restart();
  assert.equal(f.inputs(worker.id).length, 1);
  assert.equal(f.inputs(worker.id)[0]?.status, 'delivered'); assert.equal(f.deliveries(input.id), 1);
  assert.equal(f.loop.store.actors.task(worker.id).threadId, worker.threadId);
  assert.deepEqual(f.scheduled(worker.id), []);
  assert.equal(f.saved(worker.id).reminders[0]?.id, reminder.id);
});

test('a reminder delivered with a lost backend acknowledgement reconciles without another delivery after restart', async t => {
  const f = await fixture(t), worker = await f.dispatch();
  await f.schedule(worker.id, 'lost-input-receipt', Date.now());
  f.codex.loseInputAck = true; await f.loop.tick();
  const input = f.inputs(worker.id)[0]; assert.ok(input);
  assert.equal(input.status, 'uncertain'); assert.equal(f.deliveries(input.id), 1);
  await f.restart(); await f.loop.tick();
  assert.equal(f.inputs(worker.id)[0]?.status, 'delivered'); assert.equal(f.deliveries(input.id), 1);
});

test('paused tasks retain due reminders through restart until an explicit resume', async t => {
  const f = await fixture(t), worker = await f.dispatch(), dueAt = Date.now() + 1_000;
  const reminder = await f.schedule(worker.id, 'paused-follow-up', dueAt);
  assert.equal(f.scheduled(worker.id)[0]?.id, reminder.id);
  await f.loop.control(worker.id, 'pause');
  t.mock.timers.setTime(dueAt); await f.restart(); await f.loop.tick();
  const input = f.inputs(worker.id)[0]; assert.ok(input);
  assert.equal(f.loop.store.actors.task(worker.id).status, 'paused');
  assert.equal(input.status, 'held'); assert.equal(f.deliveries(input.id), 0);
  assert.deepEqual(f.scheduled(worker.id), []);
  assert.equal(f.saved(worker.id).reminders[0]?.status, 'fired');
  await f.loop.control(worker.id, 'resume'); await f.loop.tick();
  assert.equal(f.loop.store.actors.task(worker.id).status, 'running');
  assert.equal(f.inputs(worker.id)[0]?.status, 'delivered'); assert.equal(f.deliveries(input.id), 1);
  await f.restart(); assert.equal(f.deliveries(input.id), 1);
});

test('reminders are owner-only in task context, reject invalid actions, and validate safe supported epoch milliseconds', async t => {
  const f = await fixture(t, true), worker = await f.dispatch(), caller = f.coordinator().id;
  for (const dueAt of [NaN, Infinity, -Infinity, 0.5, Number.MAX_SAFE_INTEGER, -Number.MAX_SAFE_INTEGER]) {
    await assert.rejects(f.invoke(caller, {
      tool: 'manage_reminder',
      arguments: { action: 'schedule', requestId: 'invalid-time', dueAt, text: 'Wait.' },
    }));
  }
  assert.deepEqual(f.scheduled(caller), []);
  const workerReminder = await f.schedule(worker.id, 'owner-only', Date.now() + 10_000);
  assert.equal(f.scheduled(worker.id)[0]?.id, workerReminder.id);
  assert.deepEqual(f.scheduled(caller), []);
  assert.deepEqual(f.scheduled(f.coordinator('docs').id), []);
  for (const other of [caller, f.coordinator('docs').id]) await assert.rejects(f.invoke(other, {
    tool: 'manage_reminder',
    arguments: { action: 'cancel', requestId: 'foreign-cancel', reminderId: workerReminder.id },
  }), /Unknown reminder/);
  const low = await f.schedule(caller, 'low', -8_640_000_000_000_000);
  const mid = await f.schedule(caller, 'mid', 0);
  const high = await f.schedule(caller, 'high', 8_640_000_000_000_000);
  assert.deepEqual(f.scheduled(caller).map(item => item.id), [low.id, mid.id, high.id]);
  await assert.rejects(f.invoke(caller, { tool: 'manage_reminder', arguments: { action: 'list' } } as unknown as ProjectToolCall));
  await assert.rejects(f.invoke(caller, { tool: 'project_action', arguments: { action: 'list_reminders' } } as unknown as ProjectToolCall));
  assert.ok(f.codex.projectHandler && worker.threadId);
  const snapshot = f.codex.snapshot(worker.threadId); assert.ok(snapshot.turnId);
  await assert.rejects(f.codex.projectHandler({
    threadId: worker.threadId,
    turnId: snapshot.turnId,
    connectionEpoch: 'stale-epoch',
    callId: 'stale-schedule',
    call: { tool: 'manage_reminder', arguments: { action: 'schedule', requestId: 'stale-schedule', dueAt: 0, text: 'Wait.' } },
  }), /active/);
  await f.loop.tick();
  assert.equal(f.inputs(caller).length, 2);
  assert.deepEqual(f.scheduled(caller).map(item => item.id), [high.id]);
});

test('a database failure rolls back both reminder firing and its inbox input', async t => {
  const f = await fixture(t), caller = f.coordinator().id;
  const scheduled = await f.schedule(caller, 'atomic-fire', Date.now());
  const database = new DatabaseSync(join(f.root, 'tasks.sqlite'));
  t.after(() => database.close());
  database.exec("CREATE TRIGGER fail_reminder_fire BEFORE UPDATE OF status ON actor_reminders WHEN NEW.status='fired' BEGIN SELECT RAISE(ABORT,'injected database failure'); END");
  assert.throws(() => f.loop.store.mailbox.fireDueReminders(Date.now()), /injected database failure/);
  assert.deepEqual(f.inputs(caller), []);
  assert.deepEqual(f.scheduled(caller).map(item => item.id), [scheduled.id]);
  database.exec('DROP TRIGGER fail_reminder_fire');
  await f.loop.tick(); await f.loop.tick();
  const inputs = f.inputs(caller); assert.equal(inputs.length, 1); assert.ok(inputs[0]);
  assert.equal(f.deliveries(inputs[0].id), 1);
  assert.deepEqual(f.scheduled(caller), []);
  assert.equal(f.saved(caller).reminders[0]?.status, 'fired');
});

test('no scheduled reminders create no timed execution input or supervisor turn', async t => {
  const f = await fixture(t), worker = await f.dispatch();
  for (const task of [f.coordinator(), worker]) { assert.ok(task.threadId); f.codex.complete(task.threadId, null); }
  await f.loop.tick();
  const starts = f.codex.starts.length, steers = f.codex.steers.length;
  t.mock.timers.setTime(Date.now() + 30 * 24 * 60 * 60 * 1_000);
  await f.loop.tick(); await f.restart(); await f.loop.tick();
  assert.equal(f.codex.starts.length, starts); assert.equal(f.codex.steers.length, steers);
  assert.deepEqual(f.inputs(f.coordinator().id), []); assert.deepEqual(f.inputs(worker.id), []);
  assert.deepEqual(f.scheduled(worker.id), []);
  assert.equal(f.saved(worker.id).total, 0);
});
