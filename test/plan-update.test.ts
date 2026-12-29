import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  AgyAppServer,
  reconcileReplayedUpdates,
  type AgyTransport,
  type AgyTransportFactory,
  type AgyTransportHandlers,
} from '../src/adapters/agy.js';
import { codexExecutionEvent } from '../src/adapters/codex-events.js';
import { configSchema } from '../src/config.js';
import { ControlPlaneRuntime } from '../src/control/runtime.js';
import { projectConfigSchema } from '../src/domain.js';
import {
  buildStoredExecutionPlan,
  createPlanUpdateEvent,
  MAX_PLAN_EXPLANATION_LENGTH,
  MAX_PLAN_STEP_TITLE_LENGTH,
  MAX_PLAN_STEPS,
  mergeStoredExecutionPlan,
  normalizePlanStepStatus,
  normalizeRawPlanSteps,
  parseStoredExecutionPlan,
  PLAN_EVENT_ITEM_ID,
  planEventLabel,
  type ExecutionEvent,
} from '../src/execution-events.js';
import { ControlPlaneStore } from '../src/storage/index.js';
import { dispatchWorker, testProject } from './coordinated-runtime.js';
import { CodexFake, FeishuFake, GitHubFake } from './fakes.js';
import { testExecution } from './test-config.js';

function createMinimalAcpHarness(options: {
  onPrompt?: (sessionId: string, emitUpdate: (update: Record<string, unknown>) => void, complete: () => void) => void;
  replayBySession?: Record<string, Record<string, unknown>[]>;
}): { transportFactory: AgyTransportFactory; replayBySession: Record<string, Record<string, unknown>[]> } {
  let seq = 0;
  const replayBySession = options.replayBySession ?? {};

  const transportFactory: AgyTransportFactory = async (handlers: AgyTransportHandlers): Promise<AgyTransport> => {
    let closed = false;
    const emitUpdate = (sessionId: string, update: Record<string, unknown>) => {
      if (closed) return;
      handlers.message(JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId, update },
      }));
    };

    return {
      send: async line => {
        if (closed) throw new Error('transport closed');
        const msg = JSON.parse(line) as { id?: string | number; method?: string; params?: Record<string, unknown> };
        if (msg.method === undefined) return;
        const reply = (result: unknown) => {
          if (closed || msg.id === undefined) return;
          handlers.message(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
        };
        queueMicrotask(() => {
          if (closed) return;
          switch (msg.method) {
            case 'initialize':
              reply({ protocolVersion: 1, agentCapabilities: { loadSession: true } });
              return;
            case 'session/new': {
              const sessionId = `agy-plan-session-${++seq}`;
              reply({
                sessionId,
                configOptions: [{ id: 'model', currentValue: 'gemini-4-carbon', options: [{ value: 'gemini-4-carbon' }] }],
              });
              return;
            }
            case 'session/set_mode':
            case 'session/close':
              reply({});
              return;
            case 'session/load': {
              const sessionId = String(msg.params?.sessionId ?? '');
              for (const update of replayBySession[sessionId] ?? []) {
                emitUpdate(sessionId, update);
              }
              reply({
                configOptions: [{ id: 'model', currentValue: 'gemini-4-carbon', options: [{ value: 'gemini-4-carbon' }] }],
              });
              return;
            }
            case 'session/prompt': {
              const sessionId = String(msg.params?.sessionId ?? '');
              if (options.onPrompt) {
                options.onPrompt(sessionId, update => emitUpdate(sessionId, update), () => reply({ stopReason: 'end_turn' }));
              } else {
                reply({ stopReason: 'end_turn' });
              }
              return;
            }
            default:
              reply({});
          }
        });
      },
      close: async () => {
        closed = true;
      },
    };
  };

  return { transportFactory, replayBySession };
}

test('plan_update normalization maps all status aliases, truncates bounds safely (including surrogate pairs), and rejects empty plans', () => {
  const statusCases: Array<[unknown, ReturnType<typeof normalizePlanStepStatus>]> = [
    ['in_progress', 'in_progress'],
    ['inProgress', 'in_progress'],
    ['IN-PROGRESS', 'in_progress'],
    ['running', 'in_progress'],
    ['active', 'in_progress'],
    ['working', 'in_progress'],
    ['done', 'done'],
    ['completed', 'done'],
    ['complete', 'done'],
    ['finished', 'done'],
    ['success', 'done'],
    ['succeeded', 'done'],
    ['skipped', 'skipped'],
    ['skip', 'skipped'],
    ['cancelled', 'skipped'],
    ['canceled', 'skipped'],
    ['omitted', 'skipped'],
    ['failed', 'failed'],
    ['fail', 'failed'],
    ['error', 'failed'],
    ['errored', 'failed'],
    ['blocked', 'failed'],
    ['pending', 'pending'],
    ['queued', 'pending'],
    ['', 'pending'],
    [null, 'pending'],
    [42, 'pending'],
  ];
  for (const [raw, expected] of statusCases) {
    assert.equal(normalizePlanStepStatus(raw), expected, `status alias ${String(raw)}`);
  }

  assert.equal(normalizeRawPlanSteps(null), null);
  assert.equal(normalizeRawPlanSteps([]), null);
  assert.equal(normalizeRawPlanSteps([{ title: '   ', status: 'pending' }, 'invalid']), null);
  assert.equal(createPlanUpdateEvent({ threadId: 't1', turnId: 'u1', steps: [] }), null);

  // Cap at MAX_PLAN_STEPS (40) and accept title/step/content/text/description aliases.
  const manySteps = Array.from({ length: 55 }, (_, i) => {
    const keys = ['title', 'step', 'content', 'text', 'description'] as const;
    const key = keys[i % keys.length]!;
    return { [key]: `  Step   ${i + 1}\n\tdetail  `, state: i === 0 ? 'inProgress' : 'pending' };
  });
  const normalizedMany = normalizeRawPlanSteps(manySteps);
  assert.ok(normalizedMany);
  assert.equal(normalizedMany.length, MAX_PLAN_STEPS);
  assert.equal(normalizedMany[0]?.title, 'Step 1 detail');
  assert.equal(normalizedMany[0]?.status, 'in_progress');
  assert.equal(normalizedMany[39]?.title, 'Step 40 detail');

  // Surrogate-pair-safe truncation at MAX_PLAN_STEP_TITLE_LENGTH (240):
  // 238 ASCII chars + '🚀' (length 2, high surrogate at index 238, low surrogate at index 239) + 'Z'.
  // Without surrogate handling, slicing at 239 would leave an unpaired high surrogate before '…'.
  const boundaryTitle = `${'a'.repeat(MAX_PLAN_STEP_TITLE_LENGTH - 2)}🚀Z`;
  const longExplanation = `${'x'.repeat(MAX_PLAN_EXPLANATION_LENGTH - 2)}🧪extra`;
  const event = createPlanUpdateEvent({
    threadId: 'thread-1',
    turnId: 'turn-1',
    steps: [{ title: boundaryTitle, status: 'working' }],
    explanation: longExplanation,
    createdAt: 1000,
  });
  assert.ok(event);
  assert.equal(event.kind, 'plan_update');
  assert.equal(event.itemId, PLAN_EVENT_ITEM_ID);
  assert.equal(event.label, '任务步骤 · 0/1');

  const plan = parseStoredExecutionPlan(event.text);
  assert.ok(plan);
  assert.ok(plan.steps[0]!.title.length <= MAX_PLAN_STEP_TITLE_LENGTH);
  assert.ok(plan.steps[0]!.title.endsWith('…'));
  const beforeEllipsis = plan.steps[0]!.title.charCodeAt(plan.steps[0]!.title.length - 2);
  assert.equal(beforeEllipsis >= 0xd800 && beforeEllipsis <= 0xdbff, false, 'must not split high surrogate');
  assert.ok(plan.explanation && plan.explanation.length <= MAX_PLAN_EXPLANATION_LENGTH);
  assert.ok(plan.explanation.endsWith('…'));
  const expBeforeEllipsis = plan.explanation.charCodeAt(plan.explanation.length - 2);
  assert.equal(expBeforeEllipsis >= 0xd800 && expBeforeEllipsis <= 0xdbff, false, 'explanation must not split high surrogate');
});

test('plan_update preserves startedAt across merges, avoids SQLite row bloat, and isolates latestExecutionEvent from plan JSON', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'plan-update-store-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new ControlPlaneStore(dir);
  t.after(() => store.close());

  store.projects.ensureProjectRow(projectConfigSchema.parse({ id: 'p1', name: 'P1', directory: join(dir, 'repo'), repositories: [] }));
  const coord = store.actors.createCoordinator({
    id: 'coord-1',
    projectId: 'p1',
    sourceId: 'project:p1',
    prompt: 'Coordinate',
    contextDirectory: join(dir, 'ctx-coord'),
    skillPath: null,
  });
  store.actors.saveTask({ ...coord, threadId: 'thread-c1', threadBackend: 'agy', threadNode: 'local', status: 'running', executionStatus: 'running', turnId: 'turn-1', updatedAt: 100 });

  const worker = store.actors.createWorker({
    id: 'worker-1',
    projectId: 'p1',
    sourceId: 'project:p1:dispatch:coord-1:req-1',
    prompt: 'Work',
    dispatchedAt: 100,
    dispatchRequestId: 'req-1',
    dispatchedByActorId: 'coord-1',
    contextDirectory: join(dir, 'ctx-w1'),
    skillPath: null,
    capability: testExecution.worker,
    placement: { kind: 'bound', node: 'local' },
  });
  store.actors.saveTask({ ...worker, threadId: 'thread-w1', threadBackend: 'codex', threadNode: 'local', status: 'running', executionStatus: 'running', turnId: 'turn-1', updatedAt: 100 });

  const route = { backend: 'codex' as const, node: 'local' };
  store.actors.recordExecutionEvent('worker-1', route, {
    threadId: 'thread-w1',
    turnId: 'turn-1',
    itemId: 'msg-1',
    kind: 'agent_message',
    label: 'Agent',
    text: 'Starting implementation',
    createdAt: 1000,
  });

  // Repeated updates in the same turn: 10 writes must stay 1 row in execution_events.
  const baseCount = store.actors.executionEventCount('worker-1');
  const firstEvent = createPlanUpdateEvent({
    threadId: 'thread-w1',
    turnId: 'turn-1',
    steps: [
      { title: 'Inspect repository', status: 'in_progress' },
      { title: 'Edit files', status: 'pending' },
      { title: 'Run verification', status: 'pending' },
    ],
    createdAt: 2000,
  })!;
  const persistedFirst = store.actors.recordExecutionEvent('worker-1', route, firstEvent);
  assert.equal(store.actors.executionEventCount('worker-1'), baseCount + 1);
  assert.equal(parseStoredExecutionPlan(persistedFirst.text)?.currentStepStartedAt, 2000);

  for (let i = 1; i <= 8; i++) {
    const repeated = createPlanUpdateEvent({
      threadId: 'thread-w1',
      turnId: 'turn-1',
      steps: [
        { title: 'Inspect repository', status: 'in_progress' },
        { title: 'Edit files', status: 'pending' },
        { title: 'Run verification', status: 'pending' },
      ],
      createdAt: 2000 + i * 500,
    })!;
    const effective = store.actors.recordExecutionEvent('worker-1', route, repeated);
    const merged = parseStoredExecutionPlan(effective.text)!;
    assert.equal(merged.steps[0]?.startedAt, 2000, 'ongoing in_progress step must keep original startedAt');
    assert.equal(merged.steps[0]?.updatedAt, 2000, 'unchanged step status must keep previous updatedAt');
    assert.equal(merged.currentStepStartedAt, 2000);
    assert.equal(store.actors.executionEventCount('worker-1'), baseCount + 1, 'must overwrite in place without row bloat');
  }

  // Advance to step 2.
  const advanced = createPlanUpdateEvent({
    threadId: 'thread-w1',
    turnId: 'turn-1',
    steps: [
      { title: 'Inspect repository', status: 'done' },
      { title: 'Edit files', status: 'in_progress' },
      { title: 'Run verification', status: 'pending' },
    ],
    createdAt: 9000,
  })!;
  const effectiveAdvanced = store.actors.recordExecutionEvent('worker-1', route, advanced);
  const parsedAdvanced = parseStoredExecutionPlan(effectiveAdvanced.text)!;
  assert.equal(parsedAdvanced.completedCount, 1);
  assert.equal(parsedAdvanced.currentStepIndex, 1);
  assert.equal(parsedAdvanced.currentStepTitle, 'Edit files');
  assert.equal(parsedAdvanced.steps[0]?.startedAt, 2000);
  assert.equal(parsedAdvanced.steps[0]?.updatedAt, 9000);
  assert.equal(parsedAdvanced.steps[1]?.startedAt, 9000);
  assert.equal(parsedAdvanced.currentStepStartedAt, 9000);
  assert.equal(effectiveAdvanced.label, '任务步骤 · 1/3');
  assert.equal(store.actors.executionEventCount('worker-1'), baseCount + 1);

  // latestExecutionEvent and latestExecutionEventsByActor must skip plan_update so workSummary isn't polluted by JSON.
  const latestActivity = store.actors.latestExecutionEvent('worker-1', 'thread-w1');
  assert.equal(latestActivity?.kind, 'agent_message');
  assert.equal(latestActivity?.text, 'Starting implementation');
  assert.equal(store.actors.latestExecutionEventsByActor().get('worker-1')?.kind, 'agent_message');

  // New turn creates a separate row and becomes the latestPlanEvent / latestPlanEventsByActor.
  const turn2Event = createPlanUpdateEvent({
    threadId: 'thread-w1',
    turnId: 'turn-2',
    steps: [
      { title: 'Fix edge case', status: 'done' },
      { title: 'Ship patch', status: 'in_progress' },
    ],
    createdAt: 12000,
  })!;
  store.actors.recordExecutionEvent('worker-1', route, turn2Event);
  assert.equal(store.actors.executionEventCount('worker-1'), baseCount + 2);

  const latestPlan = store.actors.latestPlanEvent('worker-1', 'thread-w1');
  assert.equal(latestPlan?.turnId, 'turn-2');
  assert.equal(parseStoredExecutionPlan(latestPlan!.text)?.currentStepTitle, 'Ship patch');

  const plansByActor = store.actors.latestPlanEventsByActor();
  assert.equal(plansByActor.size, 1);
  assert.equal(plansByActor.get('worker-1')?.turnId, 'turn-2');
  assert.equal(plansByActor.has('coord-1'), false);

  // readExecutionEvents includes plan_update; readExecutionEventsWindow supports excludeKinds.
  assert.equal(store.actors.readExecutionEvents('worker-1', { threadId: 'thread-w1' }).filter(e => e.kind === 'plan_update').length, 2);
  const windowWithoutPlan = store.actors.readExecutionEventsWindow('worker-1', {
    threadId: 'thread-w1',
    limit: 20,
    excludeKinds: ['plan_update'],
  });
  assert.deepEqual(windowWithoutPlan.map(e => e.kind), ['agent_message']);
});

test('mergeStoredExecutionPlan preserves startedAt when step reorders or title matches by fallback', () => {
  const prev = buildStoredExecutionPlan({
    steps: [
      { title: 'Alpha', status: 'done' },
      { title: 'Beta', status: 'in_progress' },
    ],
    updatedAt: 1000,
  });
  const incoming = buildStoredExecutionPlan({
    steps: [
      { title: 'Alpha', status: 'done' },
      { title: 'Inserted', status: 'pending' },
      { title: 'Beta', status: 'in_progress' },
    ],
    updatedAt: 5000,
  });
  const merged = mergeStoredExecutionPlan(prev, incoming);
  assert.equal(merged.steps[2]?.title, 'Beta');
  assert.equal(merged.steps[2]?.startedAt, 1000);
  assert.equal(merged.currentStepIndex, 2);
  assert.equal(merged.currentStepStartedAt, 1000);
});

test('AGY adapter normalizes standard ACP plan, update_steps / todo_write tool calls, stringified rawInput, and split tool_call_update', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agy-plan-events-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  let completePrompt!: () => void;
  let sendUpdate!: (update: Record<string, unknown>) => void;
  const harness = createMinimalAcpHarness({
    onPrompt: (_sessionId, emit, complete) => {
      sendUpdate = emit;
      completePrompt = complete;
    },
  });

  const agy = new AgyAppServer(
    { anchorCwd: root, requestTimeoutMs: 5_000, promptAckDelayMs: 5, permissionMode: 'bypass' },
    { transportFactory: harness.transportFactory },
  );
  t.after(() => agy.close());

  const events: ExecutionEvent[] = [];
  agy.setEventHandler(event => events.push(event));

  const sessionId = await agy.createThread({ cwd: root, instructions: 'Test plan events' });
  const turnId = await agy.startTurn({
    threadId: sessionId,
    deliveryId: 'd-1',
    input: [{ kind: 'text', text: 'Work through steps' }],
  });

  // 1. Standard ACP plan notification with entries.
  sendUpdate({
    sessionUpdate: 'plan',
    explanation: 'Initial roadmap',
    entries: [
      { content: 'Analyze problem', status: 'in_progress' },
      { content: 'Write code', status: 'pending' },
    ],
    timestamp: 1000,
  });

  // 2. tool_call for update_steps with args.steps (must still emit tool_start + plan_update).
  sendUpdate({
    sessionUpdate: 'tool_call',
    toolCallId: 'tc-1',
    name: 'default_api:update_steps',
    status: 'in_progress',
    args: {
      steps: [
        { title: 'Analyze problem', status: 'done' },
        { title: 'Write code', status: 'in_progress' },
      ],
    },
    timestamp: 2000,
  });

  // 3. tool_call for todo_write with stringified rawInput.todos.
  sendUpdate({
    sessionUpdate: 'tool_call',
    toolCallId: 'tc-2',
    name: 'mcp__planner__todo_write',
    status: 'completed',
    rawInput: JSON.stringify({
      todos: [
        { content: 'Analyze problem', status: 'completed' },
        { content: 'Write code', status: 'in_progress' },
        { content: 'Verify result', status: 'pending' },
      ],
    }),
    timestamp: 3000,
  });

  // 4. Split tool_call (name present, no steps yet) + tool_call_update (same toolCallId, name omitted, rawInput object).
  sendUpdate({
    sessionUpdate: 'tool_call',
    toolCallId: 'tc-split',
    name: 'update_steps',
    status: 'in_progress',
    timestamp: 3500,
  });
  sendUpdate({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'tc-split',
    status: 'completed',
    rawInput: {
      steps: [
        { title: 'Analyze problem', status: 'done' },
        { title: 'Write code', status: 'done' },
        { title: 'Verify result', status: 'in_progress' },
      ],
    },
    timestamp: 4000,
  });

  completePrompt();
  await new Promise(resolve => setTimeout(resolve, 20));

  const planEvents = events.filter(event => event.kind === 'plan_update');
  assert.equal(planEvents.length, 4);
  assert.ok(planEvents.every(event => event.turnId === turnId && event.itemId === PLAN_EVENT_ITEM_ID));

  // Verify tool_start was preserved for plan tool calls.
  assert.ok(events.some(event => event.kind === 'tool_start' && event.itemId === 'tc-1'));
  assert.ok(events.some(event => event.kind === 'tool_start' && event.itemId === 'tc-split'));
  assert.ok(events.some(event => event.kind === 'tool_end' && event.itemId === 'tc-split'));

  const p1 = parseStoredExecutionPlan(planEvents[0]!.text)!;
  assert.equal(p1.explanation, 'Initial roadmap');
  assert.equal(p1.currentStepTitle, 'Analyze problem');
  assert.equal(p1.currentStepStartedAt, 1000);

  const p2 = parseStoredExecutionPlan(planEvents[1]!.text)!;
  assert.equal(p2.completedCount, 1);
  assert.equal(p2.currentStepTitle, 'Write code');
  assert.equal(p2.steps[0]?.startedAt, 1000);
  assert.equal(p2.steps[1]?.startedAt, 2000);

  const p3 = parseStoredExecutionPlan(planEvents[2]!.text)!;
  assert.equal(p3.totalCount, 3);
  assert.equal(p3.steps[1]?.startedAt, 2000, 'same in_progress step must keep startedAt across tool formats');

  const p4 = parseStoredExecutionPlan(planEvents[3]!.text)!;
  assert.equal(p4.completedCount, 2);
  assert.equal(p4.currentStepTitle, 'Verify result');
  assert.equal(p4.currentStepStartedAt, 4000);
  assert.equal(planEvents[3]!.label, planEventLabel(p4));
});

test('AGY session/load replay recovers latest plan and second replay is idempotent without clobbering startedAt', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agy-plan-replay-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const replayedUpdates = [
    { sessionUpdate: 'user_message_chunk', content: '[agent-loop-delivery:d-1]\nBuild feature' },
    { sessionUpdate: 'tool_call', toolCallId: 'tc-replay', name: 'update_steps', status: 'in_progress', timestamp: 10_000 },
    {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc-replay',
      status: 'completed',
      rawInput: {
        steps: [
          { title: 'Step A', status: 'done' },
          { title: 'Step B', status: 'in_progress' },
        ],
      },
      timestamp: 11_000,
    },
    { sessionUpdate: 'agent_message_chunk', content: 'Finished step A.' },
  ];

  // Unit check on reconcileReplayedUpdates directly.
  const direct = reconcileReplayedUpdates('session-replay-1', replayedUpdates);
  assert.ok(direct.latestPlan);
  assert.ok(direct.latestPlan.turnId?.startsWith('reconciled:1:'));
  assert.equal(direct.latestPlan.plan.completedCount, 1);
  assert.equal(direct.latestPlan.plan.currentStepTitle, 'Step B');
  assert.equal(direct.latestPlan.plan.currentStepStartedAt, 11_000);

  // Full attachSession + ControlPlaneStore idempotency check.
  const store = new ControlPlaneStore(join(root, 'data'));
  t.after(() => store.close());
  store.projects.ensureProjectRow(projectConfigSchema.parse({ id: 'p1', name: 'P1', directory: join(root, 'repo'), repositories: [] }));
  const coord = store.actors.createCoordinator({
    id: 'coord-1',
    projectId: 'p1',
    sourceId: 'project:p1',
    prompt: 'Coordinate',
    contextDirectory: join(root, 'ctx'),
    skillPath: null,
  });
  store.actors.saveTask({ ...coord, threadId: 'session-replay-1', threadBackend: 'agy', threadNode: 'local', status: 'idle', executionStatus: 'idle', updatedAt: 1 });

  // Seed an existing persisted plan with an earlier real startedAt (5_000) and identical steps.
  const existingPlan = createPlanUpdateEvent({
    threadId: 'session-replay-1',
    turnId: 'live-turn-1',
    steps: [
      { title: 'Step A', status: 'done' },
      { title: 'Step B', status: 'in_progress' },
    ],
    createdAt: 5_000,
  })!;
  store.actors.recordExecutionEvent('coord-1', { backend: 'agy', node: 'local' }, existingPlan);
  const countBeforeReplay = store.actors.executionEventCount('coord-1');

  const harness = createMinimalAcpHarness({
    replayBySession: { 'session-replay-1': replayedUpdates },
  });
  const agy = new AgyAppServer(
    { anchorCwd: root, requestTimeoutMs: 5_000, promptAckDelayMs: 5, permissionMode: 'bypass' },
    { transportFactory: harness.transportFactory },
  );
  t.after(() => agy.close());

  const effectiveEvents: ExecutionEvent[] = [];
  agy.setEventHandler(event => {
    const effective = store.actors.recordExecutionEvent('coord-1', { backend: 'agy', node: 'local' }, event);
    effectiveEvents.push(effective);
  });

  await agy.inspect('session-replay-1', 'instr');
  assert.equal(effectiveEvents.length, 1);
  assert.equal(effectiveEvents[0]?.kind, 'plan_update');
  // Because identical reconciled replay is a DB no-op, row count is unchanged and original startedAt (5_000) is preserved.
  assert.equal(store.actors.executionEventCount('coord-1'), countBeforeReplay);
  const persisted = parseStoredExecutionPlan(store.actors.latestPlanEvent('coord-1', 'session-replay-1')!.text)!;
  assert.equal(persisted.currentStepStartedAt, 5_000);
  assert.equal(parseStoredExecutionPlan(effectiveEvents[0]!.text)?.currentStepStartedAt, 5_000);
});

test('Codex adapter normalizes turn/plan/updated and rejects empty or invalid payloads safely', () => {
  const event = codexExecutionEvent('turn/plan/updated', {
    threadId: 'thread-codex-1',
    turnId: 'turn-codex-1',
    explanation: 'Breaking down the patch',
    plan: [
      { step: 'Inspect storage', status: 'completed' },
      { step: 'Implement migration', status: 'inProgress' },
      { step: 'Run tests', status: 'pending' },
    ],
  });
  assert.ok(event);
  assert.equal(event.kind, 'plan_update');
  assert.equal(event.threadId, 'thread-codex-1');
  assert.equal(event.turnId, 'turn-codex-1');
  assert.equal(event.itemId, PLAN_EVENT_ITEM_ID);
  assert.equal(event.label, '任务步骤 · 1/3');

  const plan = parseStoredExecutionPlan(event.text);
  assert.ok(plan);
  assert.equal(plan.explanation, 'Breaking down the patch');
  assert.equal(plan.completedCount, 1);
  assert.equal(plan.inProgressCount, 1);
  assert.equal(plan.pendingCount, 1);
  assert.equal(plan.currentStepIndex, 1);
  assert.equal(plan.currentStepTitle, 'Implement migration');

  assert.equal(codexExecutionEvent('turn/plan/updated', { threadId: 't1', turnId: 'u1', plan: [] }), null);
  assert.equal(codexExecutionEvent('turn/plan/updated', { threadId: 't1', turnId: 'u1', plan: 'not-an-array' }), null);
  assert.equal(codexExecutionEvent('turn/plan/updated', { missingThreadId: true }), null);
});

test('Watchdog treats plan_update as live activity and Runtime propagates merged plan_update to LiveExecution', async t => {
  const root = await mkdtemp(join(tmpdir(), 'plan-watchdog-runtime-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  let currentNow = Date.now() + 10_000;
  const startNow = currentNow;
  const config = configSchema.parse({
    dataDir: join(root, 'data'),
    projects: [testProject(root)],
    feishu: { userOpenId: 'ou_operator' },
    execution: {
      coordinator: testExecution.coordinator,
      worker: [testExecution.worker],
    },
    watchdog: {
      enabled: true,
      inactivityWarnMs: 60_000,
      stuckToolWarnMs: 120_000,
      hardTimeoutMs: 300_000,
      hardAction: 'warn_only',
    },
  });
  const codex = new CodexFake();
  const feishu = new FeishuFake();
  const github = new GitHubFake();
  const loop = new ControlPlaneRuntime(config, { github, feishu, codex }, undefined, { now: () => currentNow });
  t.after(() => loop.close());

  const worker = await dispatchWorker(loop, 'Execute multi-step task');
  assert.ok(worker.threadId && worker.turnId);

  codex.onEvent?.({
    threadId: worker.threadId,
    turnId: worker.turnId,
    itemId: null,
    kind: 'turn_start',
    label: '本轮开始',
    text: 'inProgress',
    createdAt: currentNow,
  });

  const initialPlan = createPlanUpdateEvent({
    threadId: worker.threadId,
    turnId: worker.turnId,
    steps: [
      { title: 'Phase 1', status: 'in_progress' },
      { title: 'Phase 2', status: 'pending' },
    ],
    createdAt: currentNow,
  })!;
  codex.onEvent?.(initialPlan);

  // Advance past inactivityWarnMs -> inactivity stall detected.
  currentNow += 70_000;
  await loop.watchdog.check(currentNow);
  assert.equal(loop.watchdog.get(worker.id)?.kind, 'inactivity');
  assert.equal(loop.watchdog.get(worker.id)?.level, 'warn');

  // Reconciled session/load replay must NOT clear an active Watchdog stall or clobber real turnId/createdAt.
  const replayedSamePlan = createPlanUpdateEvent({
    threadId: worker.threadId,
    turnId: 'reconciled:1:abcdef0123456789',
    steps: [
      { title: 'Phase 1', status: 'in_progress' },
      { title: 'Phase 2', status: 'pending' },
    ],
    createdAt: currentNow,
  })!;
  codex.onEvent?.(replayedSamePlan);
  assert.equal(loop.watchdog.get(worker.id)?.level, 'warn', 'reconciled replay must not reset watchdog stall');
  assert.equal(loop.store.actors.latestPlanEvent(worker.id, worker.threadId)?.turnId, worker.turnId);

  // Emit a subsequent live plan_update -> clears inactivity stall and preserves startedAt in LiveExecution!
  const published: ExecutionEvent[] = [];
  const unsubscribe = loop.execution.subscribe(change => {
    if (change.event && change.event.taskId === worker.id) {
      published.push({
        threadId: change.event.threadId,
        turnId: change.event.turnId,
        itemId: change.event.itemId,
        kind: change.event.kind,
        label: change.event.label,
        text: change.event.text,
        createdAt: change.event.createdAt ?? 0,
      });
    }
  });
  t.after(unsubscribe);

  const followUpPlan = createPlanUpdateEvent({
    threadId: worker.threadId,
    turnId: worker.turnId,
    steps: [
      { title: 'Phase 1', status: 'in_progress' },
      { title: 'Phase 2', status: 'pending' },
    ],
    createdAt: currentNow,
  })!;
  codex.onEvent?.(followUpPlan);

  assert.equal(loop.watchdog.get(worker.id), null, 'plan_update must clear inactivity stall');
  await loop.watchdog.check(currentNow + 10_000);
  assert.equal(loop.watchdog.get(worker.id), null, 'lastActivityAt refreshed by plan_update');

  // Runtime must have published the merged event (carrying the original startedAt = startNow) to LiveExecution.
  assert.equal(published.length, 1);
  const livePlan = parseStoredExecutionPlan(published[0]!.text)!;
  assert.equal(livePlan.currentStepStartedAt, startNow);
  assert.equal(livePlan.updatedAt, currentNow);
});

test('plan_update adversarial regressions: >40 steps keep active window, control/escaped chars stay parseable after DB persistence, stringified nested args parse, and chunkless replay stays reconciled', async t => {
  // 1. >40 steps with step 41 in_progress must preserve the active step inside the 40-step window.
  const fortyOneSteps = Array.from({ length: 41 }, (_, i) => ({
    title: `Step ${i + 1}`,
    status: i < 40 ? 'done' : 'in_progress',
  }));
  const overLimitEv = createPlanUpdateEvent({
    threadId: 'thr-41',
    turnId: 'turn-41',
    steps: fortyOneSteps,
    createdAt: 5_000,
  })!;
  const overLimitPlan = parseStoredExecutionPlan(overLimitEv.text)!;
  assert.equal(overLimitPlan.totalCount, MAX_PLAN_STEPS);
  assert.equal(overLimitPlan.completedCount, MAX_PLAN_STEPS - 1);
  assert.equal(overLimitPlan.inProgressCount, 1);
  assert.equal(overLimitPlan.currentStepTitle, 'Step 41');

  // 2. Control chars and heavy JSON escaping must never exceed executionTextLimit or corrupt persisted JSON.
  const dir = await mkdtemp(join(tmpdir(), 'plan-adversarial-store-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new ControlPlaneStore(dir);
  t.after(() => store.close());
  store.projects.ensureProjectRow(projectConfigSchema.parse({ id: 'p1', name: 'P1', directory: join(dir, 'repo'), repositories: [] }));
  const coord = store.actors.createCoordinator({
    id: 'coord-adv',
    projectId: 'p1',
    sourceId: 'project:p1',
    prompt: 'Coordinate',
    contextDirectory: join(dir, 'ctx'),
    skillPath: null,
  });
  store.actors.saveTask({ ...coord, status: 'running', executionStatus: 'running', threadId: 'thr-adv', threadBackend: 'agy', threadNode: 'local', turnId: 'real-turn-1', updatedAt: 100 });

  const noisySteps = Array.from({ length: 40 }, (_, i) => ({
    title: (`step${i}:` + '\u0001\u001b"\\'.repeat(80)).slice(0, 240),
    status: i === 0 ? 'in_progress' : 'pending',
  }));
  const noisyEv = createPlanUpdateEvent({
    threadId: 'thr-adv',
    turnId: 'real-turn-1',
    steps: noisySteps,
    explanation: '\u001b[31mexplanation\u0000' + '"\\'.repeat(200),
    createdAt: 10_000,
  })!;
  assert.ok(noisyEv.text.length <= 32_768, `serialized plan length ${noisyEv.text.length} must fit within executionTextLimit`);
  store.actors.recordExecutionEvent('coord-adv', { backend: 'agy', node: 'local' }, noisyEv);
  const persistedNoisy = store.actors.latestPlanEvent('coord-adv', 'thr-adv');
  assert.ok(persistedNoisy);
  const parsedNoisy = parseStoredExecutionPlan(persistedNoisy.text);
  assert.ok(parsedNoisy, 'persisted plan with control/escaped chars must remain valid JSON');
  assert.equal(parsedNoisy.totalCount, 40);
  assert.equal(parsedNoisy.steps[0]?.title.includes('\u0001'), false);
  assert.equal(parsedNoisy.steps[0]?.title.includes('\u001b'), false);

  // 3. Stringified rawInput.arguments and update.args must be parsed cleanly.
  const replayedNestedArgs = reconcileReplayedUpdates('sess-nested', [
    { sessionUpdate: 'user_message_chunk', content: { text: 'run' } },
    {
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-nested',
      name: 'update_steps',
      rawInput: {
        name: 'update_steps',
        arguments: JSON.stringify({
          steps: [
            { title: 'Nested A', status: 'done' },
            { title: 'Nested B', status: 'in_progress' },
          ],
        }),
      },
      status: 'completed',
    },
  ]);
  assert.equal(replayedNestedArgs.latestPlan?.plan.totalCount, 2);
  assert.equal(replayedNestedArgs.latestPlan?.plan.currentStepTitle, 'Nested B');

  const replayedStringArgs = reconcileReplayedUpdates('sess-str-args', [
    { sessionUpdate: 'user_message_chunk', content: { text: 'run' } },
    {
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-str',
      name: 'todo_write',
      args: JSON.stringify({ todos: [{ content: 'Stringified todo', status: 'in_progress' }] }),
      status: 'completed',
    },
  ]);
  assert.equal(replayedStringArgs.latestPlan?.plan.currentStepTitle, 'Stringified todo');

  // 4. Replay without user_message_chunk must tag turnId with 'reconciled:0' (never null) so idempotency holds.
  const chunklessReplay = reconcileReplayedUpdates('thr-adv', [
    { sessionUpdate: 'plan', entries: noisySteps.map(s => ({ content: s.title, status: s.status })), timestamp: 50_000 },
  ]);
  assert.equal(chunklessReplay.latestPlan?.turnId, 'reconciled:0');
  const countBeforeReplay = store.actors.executionEventCount('coord-adv');
  const replayEv = createPlanUpdateEvent({
    threadId: 'thr-adv',
    turnId: chunklessReplay.latestPlan!.turnId,
    steps: noisySteps,
    explanation: '\u001b[31mexplanation\u0000' + '"\\'.repeat(200),
    createdAt: 50_000,
  })!;
  const effectiveReplay = store.actors.recordExecutionEvent('coord-adv', { backend: 'agy', node: 'local' }, replayEv);
  assert.equal(effectiveReplay.turnId, 'real-turn-1');
  assert.equal(store.actors.executionEventCount('coord-adv'), countBeforeReplay, 'chunkless replay must not bloat rows');
  assert.equal(parseStoredExecutionPlan(store.actors.latestPlanEvent('coord-adv', 'thr-adv')!.text)?.currentStepStartedAt, 10_000);
});
