import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { EventDispatcher } from '@larksuiteoapi/node-sdk';
import { FeishuAdapter, parseDecisionAction, type FeishuDependencies, type FeishuOptions } from '../src/adapters/feishu.js';
import {
  buildFeishuDecisionCard,
  buildLegacyFeishuDecisionCard,
  DEFAULT_DECISION_CARD_MAX_BYTES,
  FEISHU_ELEMENT_ID_RE,
} from '../src/adapters/feishu-decision-card.js';
import { applyReloadableConfig, configSchema } from '../src/config.js';
import { FeishuDecisionChannel, formatDecisionClosureSummary } from '../src/control/feishu-decision-channel.js';
import { ControlPlaneRuntime } from '../src/control/runtime.js';
import { projectConfigSchema, type BusinessSource, type DecisionInterrupt } from '../src/domain.js';
import { FeishuApiError, FeishuRateLimitError, type FeishuDecisionCallbackAction } from '../src/ports.js';
import { CodexFake, FeishuFake, GitHubFake } from './fakes.js';
import { testExecution } from './test-config.js';

const OWNER_ID = 'ou_owner_1';
const FEISHU_OPTIONS: FeishuOptions = {
  appId: 'cli_test_app',
  appSecret: 'super-secret-app-key',
  userOpenId: OWNER_ID,
};

function makeDecision(overrides: Partial<DecisionInterrupt> = {}): DecisionInterrupt {
  return {
    id: 'decision:test-1',
    projectId: 'proj-1',
    businessTaskId: 'bt-1' as DecisionInterrupt['businessTaskId'],
    coordinatorId: 'coord-1',
    kind: 'review',
    reviewStage: 'plan',
    title: 'Split auth boundary from HTTP router',
    summary: 'Move LoopbackCsrfGuard behind ClientAuthGuard and extract CommandPort.',
    recommendation: 'Approve split and keep local port 8787.',
    escalationReason: null,
    brief: null,
    options: [],
    artifacts: [
      'docs/adr/0029-async-decision-control-plane.md',
      '/tmp/work/plan-details.md',
    ],
    requestId: 'req-dec-1',
    version: 1,
    status: 'open',
    supersededById: null,
    resolutionAction: null,
    resolutionOption: null,
    resolutionNote: null,
    resolvedChannel: null,
    resolvedActor: null,
    resolvedRef: null,
    resolvedAt: null,
    createdAt: 10_000,
    updatedAt: 10_000,
    ...overrides,
  };
}

function assertValidCardkitElementIds(cardJson: string): void {
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (!node || typeof node !== 'object') return;
    const record = node as Record<string, unknown>;
    if (typeof record.element_id === 'string') {
      assert.match(
        record.element_id,
        FEISHU_ELEMENT_ID_RE,
        `Feishu CardKit element_id "${record.element_id}" violates 20-char [A-Za-z][A-Za-z0-9_]{0,19} rule`,
      );
    }
    for (const value of Object.values(record)) visit(value);
  };
  visit(JSON.parse(cardJson));
}

function createCardkitHarness() {
  const createdCards: Array<{ type: string; data: string }> = [];
  const updatedCards: Array<{ cardId: string; type: string; data: string; sequence: number; uuid?: string }> = [];
  const createdMessages: Array<{ receive_id: string; msg_type: string; content: string; uuid?: string }> = [];
  const patchedElements: Array<{ cardId: string; elementId: string; content: string; sequence: number; uuid?: string }> = [];
  const deletedElements: Array<{ cardId: string; elementId: string; sequence: number; uuid?: string }> = [];
  let updateImpl: (payload: {
    path: { card_id: string };
    data: { card: { type: string; data: string }; sequence: number; uuid?: string };
  }) => Promise<{ code?: number; msg?: string; data?: Record<string, unknown> }> = async () => ({ code: 0, data: {} });
  let dispatcherRef: EventDispatcher | null = null;
  let cardSeq = 0;
  let msgSeq = 0;

  const api: NonNullable<FeishuDependencies['api']> = {
    chat: {
      list: async () => ({ code: 0, data: { items: [], has_more: false } }),
      get: async () => ({ code: 0, data: { chat_status: 'normal', owner_id: OWNER_ID, chat_mode: 'group', chat_type: 'private' } }),
      create: async () => ({ code: 0, data: { chat_id: 'oc_coord_1' } }),
    },
    message: {
      list: async () => ({ code: 0, data: { items: [], has_more: false } }),
      create: async payload => {
        createdMessages.push(payload!.data);
        return { code: 0, data: { message_id: `om_msg_${++msgSeq}` } };
      },
    },
    messageResource: {
      get: async () => { throw new Error('unused'); },
    },
  };

  const cardkit: NonNullable<FeishuDependencies['cardkit']> = {
    card: {
      create: async payload => {
        assertValidCardkitElementIds(String(payload?.data?.data ?? '{}'));
        createdCards.push(payload!.data);
        return { code: 0, data: { card_id: `ck_dec_${++cardSeq}` } };
      },
      idConvert: async () => ({ code: 0, data: { card_id: 'ck_dec_1' } }),
      update: async payload => {
        const rawData = String(payload?.data?.card?.data ?? '');
        if (rawData) assertValidCardkitElementIds(rawData);
        updatedCards.push({
          cardId: payload?.path?.card_id ?? '',
          type: payload?.data?.card?.type ?? '',
          data: rawData,
          sequence: payload?.data?.sequence ?? -1,
          uuid: payload?.data?.uuid,
        });
        return updateImpl(payload!);
      },
    },
    cardElement: {
      patch: async payload => {
        const partial = JSON.parse(String(payload?.data?.partial_element ?? '{}')) as { content?: string };
        patchedElements.push({
          cardId: payload?.path?.card_id ?? '',
          elementId: payload?.path?.element_id ?? '',
          content: partial.content ?? '',
          sequence: payload?.data?.sequence ?? -1,
          uuid: payload?.data?.uuid,
        });
        return { code: 0, data: {} };
      },
      delete: async payload => {
        deletedElements.push({
          cardId: payload?.path?.card_id ?? '',
          elementId: payload?.path?.element_id ?? '',
          sequence: payload?.data?.sequence ?? -1,
          uuid: payload?.data?.uuid,
        });
        return { code: 0, data: {} };
      },
    },
  };

  const socket: NonNullable<FeishuDependencies['socket']> = {
    start: async ({ eventDispatcher }) => {
      dispatcherRef = eventDispatcher;
    },
    close: () => {},
  };

  const invokeCardAction = (event: unknown, eventId = 'evt-1') => {
    assert.ok(dispatcherRef, 'socket must be started');
    return dispatcherRef.invoke(
      { schema: '2.0', header: { event_type: 'card.action.trigger', event_id: eventId }, event },
      { needCheck: false },
    );
  };

  return {
    api,
    cardkit,
    socket,
    createdCards,
    updatedCards,
    createdMessages,
    patchedElements,
    deletedElements,
    setUpdateImpl(fn: typeof updateImpl) { updateImpl = fn; },
    invokeCardAction,
  };
}

interface CardButtonNode {
  tag: string;
  name?: string;
  form_action_type?: string;
  type?: string;
  text?: { content: string };
  behaviors?: Array<{ type: string; value: { agent_loop_decision: string } }>;
}

interface CardColumnNode {
  tag: string;
  width?: string;
  weight?: number;
  elements: Array<{ tag: string; content?: string } & CardButtonNode>;
}

interface CardFormChildNode {
  tag: string;
  element_id?: string;
  name?: string;
  required?: boolean;
  width?: string;
  placeholder?: { tag: string; content: string };
  options?: Array<{ text: { tag: string; content: string }; value: string }>;
  columns?: Array<{ elements: CardButtonNode[] }>;
}

interface CardElementNode {
  tag: string;
  element_id?: string;
  name?: string;
  content?: string;
  flex_mode?: string;
  columns?: CardColumnNode[];
  elements?: CardFormChildNode[];
}

interface CompactDecisionCardShape {
  schema: string;
  config?: { update_multi?: boolean; width_mode?: string; summary?: { content?: string } };
  header: {
    title: { content: string };
    template: string;
    text_tag_list?: Array<{ tag: string; text: { content: string }; color: string }>;
  };
  body: {
    elements: CardElementNode[];
  };
}

function extractCardButtons(card: CompactDecisionCardShape): CardButtonNode[] {
  const formEl = card.body.elements.find(el => el.element_id === 'card_actions');
  return formEl?.elements?.find(el => el.tag === 'column_set')?.columns?.map(col => col.elements[0]!) ?? [];
}

function elementById(card: CompactDecisionCardShape, elementId: string): CardElementNode | undefined {
  return card.body.elements.find(el => el.element_id === elementId);
}

async function createRuntimeFixture(
  t: TestContext,
  options: { enabled?: boolean; statusSurfaceEnabled?: boolean; adapter?: FeishuFake | FeishuAdapter } = {},
) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'agent-loop-feishu-dec-')));
  const config = configSchema.parse({
    dataDir: dir,
    dashboard: { host: '127.0.0.1', port: 8787 },
    feishu: {
      userOpenId: OWNER_ID,
      decisionCards: { enabled: options.enabled ?? true },
      statusSurface: { enabled: options.statusSurfaceEnabled ?? false, pinTopNotice: false, minUpdateIntervalMs: 1_000 },
    },
    projects: [
      projectConfigSchema.parse({
        id: 'proj-1',
        name: 'Alpha',
        directory: dir,
        repositories: [],
      }),
    ],
    execution: testExecution,
  });
  const feishu = options.adapter ?? new FeishuFake();
  const codex = new CodexFake();
  const runtime = new ControlPlaneRuntime(config, {
    github: new GitHubFake(),
    feishu,
    codex,
  });

  runtime.store.projects.ensureProjectRow(config.projects[0]!);
  const coord = runtime.store.actors.createCoordinator({
    id: 'coord-1',
    projectId: 'proj-1',
    sourceId: 'project:proj-1:coordinator',
    prompt: 'Coordinate proj-1',
    contextDirectory: join(dir, 'coord-1'),
    skillPath: null,
  });
  runtime.store.actors.bindGroup(coord.id, 'oc_coord_1', 1_000);
  if (feishu instanceof FeishuFake) {
    feishu.groups.set(coord.id, 'oc_coord_1');
  }
  const source: BusinessSource = {
    kind: 'manual',
    messageId: 'm-1',
    chatId: 'oc_coord_1',
    senderId: OWNER_ID,
    text: 'Build feature X',
    attachments: [],
    createdAt: 1_000,
  };
  const businessTask = runtime.store.projects.createBusinessTask('proj-1', coord.id, source);

  t.after(async () => {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });

  return { dir, config, feishu, codex, runtime, coord, businessTask };
}

test('1. CardKit 2.0 layout avoids fixed-char truncation, caps question preset buttons, closes via atomic card.update, and verifies AES-GCM tokens', async () => {
  const harness = createCardkitHarness();
  const adapter = new FeishuAdapter(FEISHU_OPTIONS, {
    api: harness.api,
    cardkit: harness.cardkit,
    cardkitNative: true,
    socket: harness.socket,
  });

  const reviewDecision = makeDecision({
    summary: `Move LoopbackCsrfGuard behind ClientAuthGuard.\n${'Very long detail '.repeat(35)}TAIL_KEPT_WITHOUT_280_LIMIT`,
  });
  const localUrl = 'http://127.0.0.1:8787/#decision=decision%3Atest-1';
  const delivered = await adapter.sendDecisionCard({
    chatId: 'oc_coord_1',
    decision: reviewDecision,
    localUrl,
  });
  assert.equal(delivered.cardId, 'ck_dec_1');
  assert.equal(delivered.messageId, 'om_msg_1');
  assert.equal(delivered.sequence, 0);
  assert.equal(harness.createdMessages[0]?.msg_type, 'interactive');
  assert.deepEqual(JSON.parse(harness.createdMessages[0]!.content), { type: 'card', data: { card_id: 'ck_dec_1' } });

  const cardJson = JSON.parse(harness.createdCards[0]!.data) as CompactDecisionCardShape;
  assert.equal(cardJson.schema, '2.0');
  assert.equal(cardJson.header.template, 'orange');
  assert.match(cardJson.header.title.content, /方案拍板 v1/);
  assert.equal(cardJson.header.text_tag_list, undefined);

  const leadEl = elementById(cardJson, 'card_lead');
  assert.ok(leadEl?.content);
  assert.match(leadEl.content, /Split auth boundary from HTTP router/);
  assert.match(leadEl.content, /Move LoopbackCsrfGuard behind ClientAuthGuard\./);

  const legacyBodyEl = elementById(cardJson, 'card_legacy_body');
  assert.ok(legacyBodyEl?.content);
  assert.match(legacyBodyEl.content, /TAIL_KEPT_WITHOUT_280_LIMIT/, 'moderately long body > 400 chars must not be hard-truncated');

  const recEl = elementById(cardJson, 'card_recommendation');
  assert.ok(recEl?.content);
  assert.match(recEl.content, /Approve split and keep local port 8787\./);

  const footerEl = elementById(cardJson, 'card_footer');
  assert.ok(footerEl?.content);
  assert.match(footerEl.content, /0029-async-decision-control-plane\.md/);
  assert.match(footerEl.content, /plan-details\.md/);
  assert.doesNotMatch(footerEl.content, /\/tmp\/work\//, 'artifact directory paths should stay compact as file names');
  assert.match(footerEl.content, /http:\/\/127\.0\.0\.1:8787\/#decision=decision%3Atest-1/);

  const formEl = elementById(cardJson, 'card_actions');
  assert.equal(formEl?.tag, 'form');
  assert.equal(formEl?.name, 'decision_form');
  const noteInput = formEl?.elements?.find(el => el.tag === 'input');
  assert.equal(noteInput?.name, 'decision_note');
  const buttons = extractCardButtons(cardJson);
  assert.equal(buttons.length, 3);
  assert.equal(buttons[0]?.name, 'btn_approve');
  assert.equal(buttons[0]?.text?.content, '按推荐批准');
  assert.equal(buttons[0]?.type, 'primary_filled');
  assert.equal(buttons[0]?.form_action_type, 'submit');
  assert.equal(buttons[1]?.name, 'btn_approve_with_edits');
  assert.equal(buttons[1]?.text?.content, '带意见批准');
  assert.equal(buttons[1]?.type, 'primary');
  assert.equal(buttons[1]?.form_action_type, 'submit');
  assert.equal(buttons[2]?.name, 'btn_reject');
  assert.equal(buttons[2]?.text?.content, '打回');
  assert.equal(buttons[2]?.type, 'danger');
  assert.equal(buttons[2]?.form_action_type, 'submit');

  const approveToken = buttons[0]!.behaviors![0]!.value.agent_loop_decision;
  assert.ok(approveToken.length > 20);
  assert.ok(!approveToken.includes(reviewDecision.id), 'token must be encrypted');

  // Verify merge and scope stages plus question cards with >3 options capping and long option title handling.
  await adapter.sendDecisionCard({
    chatId: 'oc_coord_1',
    decision: makeDecision({
      id: 'decision:merge-1',
      kind: 'review',
      reviewStage: 'merge',
      version: 2,
    }),
    localUrl: 'http://127.0.0.1:8787/#decision=decision%3Amerge-1',
  });
  const mergeCard = JSON.parse(harness.createdCards[1]!.data) as CompactDecisionCardShape;
  assert.match(mergeCard.header.title.content, /合并把关 v2/);
  assert.equal(mergeCard.header.template, 'orange');

  const longOptionTitle = 'Option One with a very descriptive explanation exceeding fifty characters easily in body';
  await adapter.sendDecisionCard({
    chatId: 'oc_coord_1',
    decision: makeDecision({
      id: 'decision:q-1',
      kind: 'question',
      reviewStage: null,
      options: [
        { id: 'opt-1', title: longOptionTitle },
        { id: 'opt-2', title: 'Option Two' },
        { id: 'opt-3', title: 'Option Three' },
        { id: 'opt-4', title: 'Option Four' },
      ],
    }),
    localUrl: 'http://127.0.0.1:8787/#decision=decision%3Aq-1',
  });
  const questionCard = JSON.parse(harness.createdCards[2]!.data) as CompactDecisionCardShape;
  assert.equal(questionCard.header.template, 'blue');
  assert.match(questionCard.header.title.content, /业务追问 v1/);
  const questionOptionsEl = elementById(questionCard, 'card_options');
  assert.ok(questionOptionsEl?.content);
  assert.ok(questionOptionsEl.content.includes(longOptionTitle), 'long option title > 50 chars must stay untruncated in card_options');
  const questionButtons = extractCardButtons(questionCard);
  assert.equal(questionButtons.length, 3, 'question preset buttons are capped at 3');
  assert.equal(questionButtons[0]?.text?.content, '选项 1', 'long option button uses fallback index without ellipsis truncation');
  assert.equal(questionButtons[1]?.text?.content, 'Option Two');

  // Token verification via card.action.trigger
  const received: FeishuDecisionCallbackAction[] = [];
  const errors: unknown[] = [];
  await adapter.start(
    async () => {},
    err => errors.push(err),
    async () => {},
    undefined,
    async action => {
      received.push(action);
      return { toastType: 'success', toastContent: 'ok' };
    },
  );

  // Non-owner rejected with warning toast.
  const nonOwnerRes = await harness.invokeCardAction({
    operator: { open_id: 'ou_intruder' },
    context: { open_chat_id: 'oc_coord_1', open_message_id: 'om_msg_1' },
    action: { tag: 'button', value: { agent_loop_decision: approveToken } },
  });
  assert.deepEqual(nonOwnerRes, { toast: { type: 'warning', content: '此操作仅限项目所有者' } });
  assert.equal(received.length, 0);
  assert.equal(errors.length, 0);

  // Tampered token rejected with error toast and sanitized error.
  const tamperedToken = `${approveToken.slice(0, -6)}AAAAAA`;
  const tamperedRes = await harness.invokeCardAction({
    operator: { open_id: OWNER_ID },
    context: { open_chat_id: 'oc_coord_1', open_message_id: 'om_msg_1' },
    action: { tag: 'button', value: { agent_loop_decision: tamperedToken } },
  });
  assert.deepEqual(tamperedRes, { toast: { type: 'error', content: '此次操作未被接收，请查看最新待办状态。' } });
  assert.equal(errors.length, 1);
  assert.doesNotMatch(String(errors[0]), /super-secret|AAAAAA/);

  // Wrong chatId rejected.
  const wrongChatRes = await harness.invokeCardAction({
    operator: { open_id: OWNER_ID },
    context: { open_chat_id: 'oc_other_group', open_message_id: 'om_msg_1' },
    action: { tag: 'button', value: { agent_loop_decision: approveToken } },
  });
  assert.deepEqual(wrongChatRes, { toast: { type: 'error', content: '此次操作未被接收，请查看最新待办状态。' } });
  assert.equal(errors.length, 2);

  // Forged token signed with wrong appSecret rejected.
  assert.equal(
    parseDecisionAction({
      operator: { open_id: 'ou_intruder' },
      context: { open_chat_id: 'oc_coord_1' },
      action: { value: { agent_loop_decision: approveToken } },
    }, FEISHU_OPTIONS),
    null,
  );
  const wrongSecretAdapter = new FeishuAdapter(
    { ...FEISHU_OPTIONS, appSecret: 'wrong-secret' },
    { api: harness.api, cardkit: harness.cardkit, cardkitNative: true },
  );
  await wrongSecretAdapter.sendDecisionCard({
    chatId: 'oc_coord_1',
    decision: reviewDecision,
    localUrl,
  });
  const foreignToken = extractCardButtons(JSON.parse(harness.createdCards[3]!.data) as CompactDecisionCardShape)[0]!
    .behaviors![0]!.value.agent_loop_decision;
  const foreignRes = await harness.invokeCardAction({
    operator: { open_id: OWNER_ID },
    context: { open_chat_id: 'oc_coord_1', open_message_id: 'om_msg_1' },
    action: { tag: 'button', value: { agent_loop_decision: foreignToken } },
  });
  assert.deepEqual(foreignRes, { toast: { type: 'error', content: '此次操作未被接收，请查看最新待办状态。' } });
  assert.equal(received.length, 0);

  // closeDecisionCard uses atomic cardkit.card.update (no patch/delete), strips card_actions, updates header & preserves footer.
  await adapter.closeDecisionCard({
    cardId: 'ck_dec_1',
    sequence: 1,
    uuid: 'u-close-1',
    decision: { ...reviewDecision, status: 'resolved', resolutionAction: 'approve' },
    summaryText: '已由飞书手机端批准',
    localUrl,
  });
  assert.equal(harness.patchedElements.length, 0);
  assert.equal(harness.deletedElements.length, 0);
  assert.equal(harness.updatedCards.length, 1);
  assert.equal(harness.updatedCards[0]?.cardId, 'ck_dec_1');
  assert.equal(harness.updatedCards[0]?.sequence, 1);
  assert.equal(harness.updatedCards[0]?.uuid, 'u-close-1');
  const closedCard = JSON.parse(harness.updatedCards[0]!.data) as CompactDecisionCardShape;
  assert.equal(closedCard.header.template, 'green');
  assert.deepEqual(closedCard.header.text_tag_list, [
    { tag: 'text_tag', text: { tag: 'plain_text', content: '已批准' }, color: 'green' },
  ]);
  assert.equal(elementById(closedCard, 'card_actions'), undefined);
  assert.match(elementById(closedCard, 'card_receipt')?.content ?? '', /已由飞书手机端批准/);
  assert.match(elementById(closedCard, 'card_footer')?.content ?? '', /0029-async-decision-control-plane\.md/);
  assert.match(elementById(closedCard, 'card_footer')?.content ?? '', /http:\/\/127\.0\.0\.1:8787\/#decision=decision%3Atest-1/);

  // Non-cardkit legacy fallback works gracefully without throwing and shares normalized content.
  const legacyAdapter = new FeishuAdapter(FEISHU_OPTIONS, { api: harness.api });
  const legacyDelivery = await legacyAdapter.sendDecisionCard({
    chatId: 'oc_coord_1',
    decision: makeDecision({
      id: 'decision:legacy-1',
      kind: 'question',
      options: [{ id: 'opt-1', title: longOptionTitle }],
    }),
    localUrl: 'http://127.0.0.1:8787/#decision=decision%3Alegacy-1',
  });
  assert.equal(legacyDelivery.cardId, legacyDelivery.messageId);
  const legacyPayload = JSON.parse(harness.createdMessages.at(-1)!.content) as {
    config: { wide_screen_mode: boolean };
    header: { template: string };
    elements: Array<{ tag: string; content?: string; actions?: Array<{ text: { content: string } }> }>;
  };
  assert.equal(legacyPayload.config.wide_screen_mode, true);
  assert.equal(legacyPayload.header.template, 'blue');
  assert.ok(legacyPayload.elements.some(el => (el.content ?? '').includes(longOptionTitle)));
  assert.equal(legacyPayload.elements.at(-1)?.actions?.[0]?.text.content, '选项 1');
  await legacyAdapter.closeDecisionCard({
    cardId: legacyDelivery.cardId,
    sequence: 1,
    uuid: 'u-legacy-close',
    decision: { ...reviewDecision, status: 'resolved', resolutionAction: 'approve' },
    summaryText: '已由本机决策收件箱批准',
  });
});

test('2. Mobile card click with form_value.decision_note promotes review approve to approve_with_edits, wakes coordinator, and closes card', async t => {
  const harness = createCardkitHarness();
  const adapter = new FeishuAdapter(FEISHU_OPTIONS, {
    api: harness.api,
    cardkit: harness.cardkit,
    cardkitNative: true,
    socket: harness.socket,
  });
  const fx = await createRuntimeFixture(t, { adapter });

  const coordThread = await fx.codex.createThread({ cwd: fx.dir, instructions: 'coord', role: 'coordinator' });
  const coordTask = fx.runtime.store.actors.task(fx.coord.id);
  coordTask.threadId = coordThread;
  coordTask.threadBackend = 'codex';
  coordTask.status = 'idle';
  coordTask.executionStatus = 'idle';
  fx.runtime.store.actors.saveTask(coordTask);

  await fx.runtime.start();

  const created = await fx.runtime.decisions.requestDecision({
    projectId: 'proj-1',
    businessTaskId: fx.businessTask.id,
    coordinatorId: fx.coord.id,
    kind: 'review',
    reviewStage: 'plan',
    title: 'Approve feature X plan',
    summary: 'Split into 2 small PRs.',
    recommendation: 'Approve split.',
    requestId: 'req-mobile-edits',
  });
  await fx.runtime.decisions.drain();

  assert.equal(harness.createdCards.length, 1);
  const editsToken = extractCardButtons(JSON.parse(harness.createdCards[0]!.data) as CompactDecisionCardShape)
    .find(b => b.name === 'btn_approve_with_edits')!
    .behaviors![0]!.value.agent_loop_decision;

  const callbackRes = await harness.invokeCardAction({
    operator: { open_id: OWNER_ID },
    context: { open_chat_id: 'oc_coord_1', open_message_id: 'om_msg_1' },
    action: {
      tag: 'button',
      value: { agent_loop_decision: editsToken },
      form_value: { decision_note: '  先补回归测试再合并  ' },
    },
  });
  assert.deepEqual(callbackRes, {
    toast: { type: 'success', content: '决定已接收，正在唤醒协调者继续推进' },
  });

  await fx.runtime.decisions.drain();
  await fx.runtime.lanes.drain();

  const resolved = fx.runtime.store.decisions.getById(created.decision.id)!;
  assert.equal(resolved.status, 'resolved');
  assert.equal(resolved.version, 2);
  assert.equal(resolved.resolutionAction, 'approve_with_edits');
  assert.equal(resolved.resolutionNote, '先补回归测试再合并');
  assert.equal(resolved.resolvedChannel, 'feishu_card');
  assert.equal(resolved.resolvedActor, `feishu:${OWNER_ID}`);

  // Coordinator mailbox received decision_resolution provenance and coordinator turn was started.
  const mailboxItems = fx.runtime.store.mailbox.inputs(fx.coord.id, { origin: 'user' });
  assert.equal(mailboxItems.length, 1);
  assert.equal(mailboxItems[0]!.provenance.kind, 'decision_resolution');
  assert.match(mailboxItems[0]!.message.text, /approve_with_edits/);
  assert.match(mailboxItems[0]!.message.text, /先补回归测试再合并/);
  assert.equal(fx.codex.starts.length, 1);

  // Card was closed atomically via CardKit card.update.
  assert.equal(harness.patchedElements.length, 0);
  assert.equal(harness.deletedElements.length, 0);
  assert.equal(harness.updatedCards.length, 1);
  assert.equal(harness.updatedCards[0]?.cardId, 'ck_dec_1');
  const closedCard2 = JSON.parse(harness.updatedCards[0]!.data) as CompactDecisionCardShape;
  assert.equal(closedCard2.header.template, 'green');
  assert.deepEqual(closedCard2.header.text_tag_list, [
    { tag: 'text_tag', text: { tag: 'plain_text', content: '带意见批准' }, color: 'green' },
  ]);
  assert.equal(elementById(closedCard2, 'card_actions'), undefined);
  assert.match(elementById(closedCard2, 'card_receipt')?.content ?? '', /已由飞书手机端带意见批准：先补回归测试再合并/);
  assert.match(elementById(closedCard2, 'card_footer')?.content ?? '', /#decision=/);
  assert.equal(fx.runtime.store.decisions.listDeliveries(created.decision.id)[0]?.state, 'closed');

  // Verify question with preset option + note keeps action='answer' with both optionId and note.
  const qCreated = await fx.runtime.decisions.requestDecision({
    projectId: 'proj-1',
    businessTaskId: fx.businessTask.id,
    coordinatorId: fx.coord.id,
    kind: 'question',
    title: 'Choose deploy window',
    summary: 'Tonight or tomorrow morning?',
    recommendation: 'Tonight.',
    options: [
      { id: 'tonight', title: '今晚窗口' },
      { id: 'tomorrow', title: '明早窗口' },
    ],
    requestId: 'req-mobile-question',
  });
  await fx.runtime.decisions.drain();
  const qButtons = extractCardButtons(JSON.parse(harness.createdCards[1]!.data) as CompactDecisionCardShape);
  const opt2Token = qButtons[1]!.behaviors![0]!.value.agent_loop_decision;
  const qRes = await harness.invokeCardAction({
    operator: { open_id: OWNER_ID },
    context: { open_chat_id: 'oc_coord_1', open_message_id: 'om_msg_2' },
    action: {
      tag: 'button',
      value: { agent_loop_decision: opt2Token },
      form_value: { decision_note: '避开晚高峰' },
    },
  });
  assert.deepEqual(qRes, {
    toast: { type: 'success', content: '决定已接收，正在唤醒协调者继续推进' },
  });
  await fx.runtime.decisions.drain();
  const qResolved = fx.runtime.store.decisions.getById(qCreated.decision.id)!;
  assert.equal(qResolved.resolutionAction, 'answer');
  assert.equal(qResolved.resolutionOption, 'tomorrow');
  assert.equal(qResolved.resolutionNote, '避开晚高峰');
});

test('3. Local command resolution, supersession, and cancellation fan out to close the remote Feishu card automatically', async t => {
  const fx = await createRuntimeFixture(t);
  const feishu = fx.feishu as FeishuFake;

  const first = await fx.runtime.decisions.requestDecision({
    projectId: 'proj-1',
    businessTaskId: fx.businessTask.id,
    coordinatorId: fx.coord.id,
    kind: 'review',
    reviewStage: 'merge',
    title: 'Merge PR #42',
    summary: 'All checks passed.',
    recommendation: 'Approve merge.',
    requestId: 'req-local-fanout-1',
  });
  await fx.runtime.decisions.drain();

  assert.equal(feishu.decisionCardsSent.length, 1);
  assert.equal(feishu.decisionCardsSent[0]?.chatId, 'oc_coord_1');
  assert.equal(
    feishu.decisionCardsSent[0]?.localUrl,
    `http://127.0.0.1:8787/#decision=${encodeURIComponent(first.decision.id)}`,
  );

  // Local CommandPort resolution closes the Feishu card automatically.
  const resolved = await fx.runtime.commandPort().resolveDecision({
    decisionId: first.decision.id,
    expectedVersion: 1,
    action: 'approve',
    channel: 'local_web',
    actorIdentity: 'loopback-owner',
    idempotencyKey: 'local-approve-1',
  });
  assert.equal(resolved.outcome, 'resolved');
  await fx.runtime.decisions.drain();

  assert.equal(feishu.decisionCardsClosed.length, 1);
  assert.equal(feishu.decisionCardsClosed[0]?.cardId, feishu.decisionCardsSent[0]?.cardId);
  assert.match(feishu.decisionCardsClosed[0]?.summaryText ?? '', /已由本机决策收件箱批准/);
  assert.equal(feishu.decisionCardsClosed[0]?.sequence, 1);
  assert.equal(fx.runtime.store.decisions.listDeliveries(first.decision.id)[0]?.state, 'closed');

  // Request v1 then supersede with replaceExisting: true -> v1 card closed with superseded summary, v2 card sent.
  const v1 = await fx.runtime.decisions.requestDecision({
    projectId: 'proj-1',
    businessTaskId: fx.businessTask.id,
    coordinatorId: fx.coord.id,
    kind: 'review',
    reviewStage: 'plan',
    title: 'Plan v1',
    summary: 'Initial draft.',
    recommendation: 'Approve draft.',
    requestId: 'req-sup-v1',
  });
  await fx.runtime.decisions.drain();
  assert.equal(feishu.decisionCardsSent.length, 2);

  const v2 = await fx.runtime.decisions.requestDecision({
    projectId: 'proj-1',
    businessTaskId: fx.businessTask.id,
    coordinatorId: fx.coord.id,
    kind: 'review',
    reviewStage: 'plan',
    title: 'Plan v2',
    summary: 'Revised draft.',
    recommendation: 'Approve v2.',
    requestId: 'req-sup-v2',
    replaceExisting: true,
  });
  await fx.runtime.decisions.drain();
  assert.equal(feishu.decisionCardsSent.length, 3);
  assert.equal(feishu.decisionCardsClosed.length, 2);
  assert.equal(feishu.decisionCardsClosed[1]?.decision.id, v1.decision.id);
  assert.equal(feishu.decisionCardsClosed[1]?.summaryText, '已被新版方案取代，本卡作废');

  // Cancelling v2 closes v2 card automatically.
  await fx.runtime.decisions.cancelDecision({
    projectId: 'proj-1',
    decisionId: v2.decision.id,
    reason: 'Issue closed upstream',
    actor: fx.coord.id,
  });
  await fx.runtime.decisions.drain();
  assert.equal(feishu.decisionCardsClosed.length, 3);
  assert.equal(feishu.decisionCardsClosed[2]?.decision.id, v2.decision.id);
  assert.match(feishu.decisionCardsClosed[2]?.summaryText ?? '', /待办已取消：Issue closed upstream/);
});

test('4. Stale version or already-resolved mobile card click returns warning/info toast without waking coordinator again', async t => {
  const fx = await createRuntimeFixture(t);
  const feishu = fx.feishu as FeishuFake;
  await fx.runtime.start();

  const created = await fx.runtime.decisions.requestDecision({
    projectId: 'proj-1',
    businessTaskId: fx.businessTask.id,
    coordinatorId: fx.coord.id,
    kind: 'review',
    reviewStage: 'plan',
    title: 'Check optimistic version fencing',
    summary: 'Verify stale mobile clicks fail safely.',
    recommendation: 'Approve.',
    requestId: 'req-stale-1',
  });
  await fx.runtime.decisions.drain();

  // Case A: simulate open decision whose version advanced to 2 while mobile holds expectedVersion: 1.
  fx.runtime.store.db.prepare('UPDATE decision_interrupts SET version = 2 WHERE id = ?').run(created.decision.id);
  const staleRes = await feishu.triggerDecisionAction({
    decisionId: created.decision.id,
    expectedVersion: 1,
    action: 'approve',
    chatId: 'oc_coord_1',
    senderId: OWNER_ID,
    messageId: 'om_stale_1',
  });
  assert.deepEqual(staleRes, {
    toastType: 'warning',
    toastContent: '该待办已更新至新版，当前卡片已过期',
  });
  assert.equal(fx.runtime.store.mailbox.inputs(fx.coord.id, { origin: 'user' }).length, 0);
  assert.equal(fx.runtime.store.decisions.getById(created.decision.id)?.status, 'open');

  // Case B: resolve via local_web, then mobile clicks old card -> info toast & no duplicate wakeup.
  await fx.runtime.commandPort().resolveDecision({
    decisionId: created.decision.id,
    expectedVersion: 2,
    action: 'approve',
    channel: 'local_web',
    actorIdentity: 'loopback-owner',
    idempotencyKey: 'local-v2',
  });
  await fx.runtime.decisions.drain();
  const initialUserInputs = fx.runtime.store.mailbox.inputs(fx.coord.id, { origin: 'user' }).length;
  assert.equal(initialUserInputs, 1);

  const dupRes = await feishu.triggerDecisionAction({
    decisionId: created.decision.id,
    expectedVersion: 2,
    action: 'reject',
    note: 'Too late',
    chatId: 'oc_coord_1',
    senderId: OWNER_ID,
    messageId: 'om_decision_1',
  });
  assert.deepEqual(dupRes, {
    toastType: 'info',
    toastContent: '该待办已在其他端处理完毕',
  });
  assert.equal(fx.runtime.store.mailbox.inputs(fx.coord.id, { origin: 'user' }).length, 1);
  assert.equal(fx.runtime.store.decisions.getById(created.decision.id)?.resolutionAction, 'approve');
});

test('5. Toggling feishu.decisionCards.enabled to false skips Feishu card delivery while local control plane resolves cleanly', async t => {
  const fx = await createRuntimeFixture(t, { enabled: true });
  const feishu = fx.feishu as FeishuFake;

  // Hot-reload toggle off via applyReloadableConfig.
  const nextConfig = configSchema.parse({
    dataDir: fx.dir,
    dashboard: { host: '127.0.0.1', port: 8787 },
    feishu: {
      userOpenId: OWNER_ID,
      decisionCards: { enabled: false },
    },
    projects: [
      projectConfigSchema.parse({
        id: 'proj-1',
        name: 'Alpha',
        directory: fx.dir,
        repositories: [],
      }),
    ],
    execution: testExecution,
  });
  applyReloadableConfig(fx.config, nextConfig);

  const created = await fx.runtime.decisions.requestDecision({
    projectId: 'proj-1',
    businessTaskId: fx.businessTask.id,
    coordinatorId: fx.coord.id,
    kind: 'review',
    reviewStage: 'merge',
    title: 'Local-only decision when Feishu cards disabled',
    summary: 'Should not deliver a Feishu card.',
    recommendation: 'Approve locally.',
    requestId: 'req-toggle-off',
  });
  await fx.runtime.decisions.drain();
  await fx.runtime.decisions.reconcileDeliveries();

  assert.equal(feishu.decisionCardsSent.length, 0);
  assert.equal(fx.runtime.store.decisions.listDeliveries(created.decision.id).length, 0);

  // Local control plane resolves cleanly without Feishu card delivery.
  const localRes = await fx.runtime.commandPort().resolveDecision({
    decisionId: created.decision.id,
    expectedVersion: 1,
    action: 'approve',
    channel: 'local_web',
    actorIdentity: 'loopback-owner',
    idempotencyKey: 'local-toggle-off',
  });
  assert.equal(localRes.outcome, 'resolved');
  await fx.runtime.decisions.drain();
  assert.equal(feishu.decisionCardsClosed.length, 0);
  assert.equal(fx.runtime.store.decisions.getById(created.decision.id)?.status, 'resolved');
});

test('6. Pinned status surface card reflects open decision interrupts in urgent tier via ControlPlaneRuntime', async t => {
  const fx = await createRuntimeFixture(t, { statusSurfaceEnabled: true });
  const feishu = fx.feishu as FeishuFake;

  // Initial pinned status card before any decision -> pending (wathet).
  await fx.runtime.statusSurface.reconcileProject('proj-1');
  assert.equal(feishu.statusCardsCreated.length, 1);
  assert.equal(JSON.parse(feishu.statusCardsCreated[0]!.cardJson).header.template, 'wathet');

  // Requesting an open decision schedules and promotes status card to urgent with decision summary.
  const { decision } = await fx.runtime.decisions.requestDecision({
    projectId: 'proj-1',
    businessTaskId: fx.businessTask.id,
    coordinatorId: fx.coord.id,
    kind: 'review',
    reviewStage: 'merge',
    title: 'Merge async decision Unit 04',
    summary: 'Ready for merge review in control plane.',
    recommendation: 'Merge now.',
    requestId: 'req-ss-runtime',
  });
  await fx.runtime.decisions.drain();
  await fx.runtime.statusSurface.reconcileProject('proj-1');

  assert.equal(feishu.statusCardsUpdated.length, 1);
  const urgentCard = JSON.parse(feishu.statusCardsUpdated[0]!.cardJson) as {
    header: { template: string; text_tag_list: Array<{ text: { content: string } }> };
    body: { elements: Array<{ content?: string }> };
  };
  assert.equal(urgentCard.header.template, 'orange');
  assert.ok(urgentCard.header.text_tag_list.some(tag => tag.text.content === '需介入 1'));
  assert.match(urgentCard.body.elements[0]?.content ?? '', /Merge async decision Unit 04/);
  assert.match(urgentCard.body.elements[0]?.content ?? '', /合并把关/);

  // Resolving decision removes it from urgent tier and updates pinned status card again.
  await fx.runtime.commandPort().resolveDecision({
    decisionId: decision.id,
    expectedVersion: 1,
    action: 'approve',
    channel: 'local_web',
    actorIdentity: 'loopback-owner',
    idempotencyKey: 'local-ss-clear',
  });
  await fx.runtime.decisions.drain();
  await fx.runtime.statusSurface.reconcileProject('proj-1');

  assert.equal(feishu.statusCardsUpdated.length, 2);
  const clearedCard = JSON.parse(feishu.statusCardsUpdated[1]!.cardJson) as {
    header: { template: string };
    body: { elements: Array<{ content?: string }> };
  };
  assert.equal(clearedCard.header.template, 'wathet');
  assert.doesNotMatch(JSON.stringify(clearedCard), /Merge async decision Unit 04/);
});

test('7. Structured brief card renders lead, escalation, risks before facts/changes, column_set facts, verification, artifacts, and native hr dividers', () => {
  const decision = makeDecision({
    id: 'decision:brief-1',
    kind: 'review',
    reviewStage: 'scope',
    escalationReason: '自动档在检测到数据库迁移后升级人工拍板',
    brief: {
      headline: 'Split token boundary and migrate legacy sessions cleanly.',
      facts: [
        { label: 'Branch', value: 'feat/cardkit-v2', mono: true },
        { label: 'Owner', value: 'Core Control Plane' },
        { label: 'Scope', value: '5 files, +210 / -180' },
      ],
      changes: [
        { label: 'API', text: 'Use cardkit.card.update for terminal decision closure' },
        { label: 'Format', text: 'Render structured facts with bisect column_set' },
      ],
      verification: [
        { label: 'Typecheck', status: 'pass', detail: '0 errors' },
        { label: 'Integration', status: 'warn', detail: '1 slow fake skipped' },
      ],
      risks: [
        { kind: 'side_effect', text: 'Updates remote pinned Feishu message header in-place', severity: 'high' },
        { kind: 'risk', text: 'Requires CardKit 2.0 card.update permission', severity: 'medium' },
      ],
    },
    artifacts: [
      'C:\\repo\\agent-loop\\docs\\adr\\0029-decision.md',
      '/var/tmp/build/diff-summary.txt',
    ],
  });

  const card = buildFeishuDecisionCard({
    decision,
    localUrl: 'http://127.0.0.1:8787/#decision=decision%3Abrief-1',
    mode: 'open',
    buttons: [
      { name: 'btn_approve', label: '按推荐批准', type: 'primary', value: { ok: 1 } },
    ],
  }) as unknown as CompactDecisionCardShape;

  assert.equal(card.header.title.content, '范围变更 v1');
  assert.equal(card.header.template, 'orange');
  assert.deepEqual(card.header.text_tag_list, [
    { tag: 'text_tag', text: { tag: 'plain_text', content: '自动档升级' }, color: 'orange' },
    { tag: 'text_tag', text: { tag: 'plain_text', content: '含外部副作用' }, color: 'red' },
  ]);

  const ids = card.body.elements.map(el => el.element_id ?? el.tag);
  const risksIdx = ids.indexOf('card_risks');
  const colIdx = ids.indexOf('column_set');
  const verifyIdx = ids.indexOf('card_verification');
  const changesIdx = ids.indexOf('card_changes');
  const recIdx = ids.indexOf('card_recommendation');
  assert.ok(risksIdx > 0 && colIdx > risksIdx && verifyIdx > colIdx && changesIdx > verifyIdx && recIdx > changesIdx);
  assert.ok(card.body.elements.some(el => el.tag === 'hr'), 'native hr dividers must separate sections');

  assert.match(elementById(card, 'card_lead')?.content ?? '', /Split token boundary and migrate legacy sessions cleanly\./);
  assert.match(elementById(card, 'card_escalation')?.content ?? '', /自动档在检测到数据库迁移后升级人工拍板/);
  assert.match(elementById(card, 'card_risks')?.content ?? '', /外部副作用 · 高/);
  assert.match(elementById(card, 'card_verification')?.content ?? '', /\*\*通过\*\* Typecheck：0 errors/);
  assert.match(elementById(card, 'card_changes')?.content ?? '', /\*\*API\*\*/);

  const factRows = card.body.elements.filter(el => el.tag === 'column_set');
  assert.equal(factRows.length, 2);
  assert.equal(factRows[0]?.flex_mode, 'bisect');
  assert.equal(factRows[0]?.columns?.[0]?.elements[0]?.content, "<font color='grey'>Branch</font>  `feat/cardkit-v2`");
  assert.equal(factRows[1]?.columns?.length, 1, 'odd final facts row stays single-column with no empty CardKit column');

  const footer = elementById(card, 'card_footer')?.content ?? '';
  assert.match(footer, /`0029-decision\.md`/);
  assert.match(footer, /`diff-summary\.txt`/);
  assert.doesNotMatch(footer, /C:\\repo|\/var\/tmp/);
});

test('8. Markdown safety prevents Setext headings, soft-break collapse, unescaped HTML, and secret leaks across legacy and structured cards', () => {
  const decision = makeDecision({
    title: 'Fix <script>tag</script> *bold* [link]',
    summary: [
      'First sentence conclusion.',
      'Second prose line that should stay separated',
      '---',
      'Third prose line after hr',
      '===',
      '***',
      '___',
      '- list item 1',
      '- list item 2',
      '```ts',
      'const insideFence = "---";',
      '---',
      '```',
      '| ColA | ColB |',
      '| --- | --- |',
      '| val1 | val2 |',
    ].join('\n'),
    recommendation: 'Proceed with ghp_1234567890abcdef1234567890abcdef carefully\n---\nKeep <check> safe',
  });

  const card = buildFeishuDecisionCard({
    decision,
    localUrl: 'http://127.0.0.1:8787/#decision=decision%3Amd-safe',
    mode: 'open',
    buttons: [{ name: 'btn_approve', label: '按推荐批准', type: 'primary', value: {} }],
  }) as unknown as CompactDecisionCardShape;

  const markdownElements = card.body.elements.filter(el => el.tag === 'markdown');
  for (const el of markdownElements) {
    const text = el.content ?? '';
    assert.doesNotMatch(text, /ghp_1234567890abcdef/, 'secrets must be redacted');
    assert.doesNotMatch(text, /<script>/, 'raw HTML tags in text must be escaped');
    // Outside fenced code blocks, no <non-empty>\n--- should exist.
    const withoutFences = text.replace(/```[\s\S]*?```/g, '');
    assert.doesNotMatch(withoutFences, /\S[^\n]*\n\s*(?:---+|===+)\s*(?:\n|$)/, 'must never emit Setext heading underlines');
  }

  const legacyContent = elementById(card, 'card_legacy_body')?.content ?? '';
  assert.match(legacyContent, /Second prose line that should stay separated\n\nThird prose line after hr/);
  assert.match(legacyContent, /- list item 1\n- list item 2/);
  assert.match(legacyContent, /\| ColA \| ColB \|\n\| --- \| --- \|\n\| val1 \| val2 \|/);
  assert.match(legacyContent, /```ts\nconst insideFence = "---";\n---\n```/);
  assert.match(elementById(card, 'card_recommendation')?.content ?? '', /\\\[REDACTED\\_GITHUB\\_TOKEN\\\]/);
  assert.match(elementById(card, 'card_recommendation')?.content ?? '', /&lt;check&gt;/);
});

test('9. Priority-based UTF-8 byte budget drops lowest-priority sections first and enforces maxBytes limit', () => {
  const richDecision = makeDecision({
    id: 'decision:budget-1',
    kind: 'question',
    escalationReason: 'Auto escalation due to side effect and wide schema touch.',
    brief: {
      headline: 'Choose database migration rollout strategy for production clusters.',
      facts: Array.from({ length: 8 }, (_, idx) => ({
        label: `Fact${idx + 1}`,
        value: `Context value ${idx + 1} with extra diagnostic metadata`,
      })),
      changes: Array.from({ length: 6 }, (_, idx) => ({
        label: `Mod${idx + 1}`,
        text: `Updated component ${idx + 1} `.repeat(4).trim(),
      })),
      verification: Array.from({ length: 5 }, (_, idx) => ({
        label: `Suite ${idx + 1}`,
        status: 'pass' as const,
        detail: `Detailed metrics for suite ${idx + 1} `.repeat(4).trim(),
      })),
      risks: [
        { kind: 'risk', text: 'Low-priority rollout notice '.repeat(4).trim(), severity: 'low' },
        { kind: 'side_effect', text: 'Executes irreversible DDL migration on primary store', severity: 'high' },
      ],
    },
    options: [
      { id: 'opt-1', title: 'Option Alpha stays untruncated even when descriptions or later options drop', description: 'Desc '.repeat(20).trim() },
      { id: 'opt-2', title: 'Option Beta secondary path', description: 'Beta desc '.repeat(20).trim() },
    ],
    artifacts: Array.from({ length: 12 }, (_, idx) => `/tmp/work/artifact-file-${idx + 1}.md`),
    recommendation: 'Use Option Alpha after off-peak backup. Secondary explanatory sentence that can collapse.',
  });

  // Step-down budget where changes/verification/facts drop while high-priority side_effect risk and option title survive.
  const tightBudget = 2_400;
  const boundedCard = buildFeishuDecisionCard(
    {
      decision: richDecision,
      localUrl: 'http://127.0.0.1:8787/#decision=decision%3Abudget-1',
      mode: 'open',
      buttons: [{ name: 'btn_opt_0', label: '选项 1', type: 'primary', value: { t: 'tok' } }],
    },
    { maxBytes: tightBudget },
  ) as unknown as CompactDecisionCardShape;

  const serializedBytes = Buffer.byteLength(JSON.stringify(boundedCard), 'utf8');
  assert.ok(serializedBytes <= tightBudget, `expected <= ${tightBudget}, got ${serializedBytes}`);
  assert.ok(elementById(boundedCard, 'card_omitted_notice'), 'omitted notice must be added when sections drop');
  assert.equal(elementById(boundedCard, 'card_changes'), undefined, 'lowest-priority changes drop first');
  assert.ok(
    (elementById(boundedCard, 'card_risks')?.content ?? '').includes('Executes irreversible DDL migration'),
    'high-severity side_effect risk must outlive lower-priority sections',
  );

  // Emergency huge headline/summaryText/title fallback still respects DEFAULT_DECISION_CARD_MAX_BYTES.
  const oversizedDecision = makeDecision({
    title: 'T'.repeat(25_000),
    summary: 'H'.repeat(30_000),
    status: 'resolved',
    resolutionAction: 'approve',
  });
  const emergencyCard = buildFeishuDecisionCard({
    decision: oversizedDecision,
    localUrl: 'http://127.0.0.1:8787/#decision=decision%3Aoversized',
    mode: 'closed',
    summaryText: 'S'.repeat(25_000),
  });
  assert.ok(
    Buffer.byteLength(JSON.stringify(emergencyCard), 'utf8') <= DEFAULT_DECISION_CARD_MAX_BYTES,
    'emergency trimming must stay within DEFAULT_DECISION_CARD_MAX_BYTES',
  );

  // Verify single-field emergency binary search returns the best fitting payload (not the last oversized probe).
  const singleOversized = makeDecision({
    title: 'Short title',
    summary: 'H'.repeat(3_000),
    status: 'resolved',
    resolutionAction: 'approve',
  });
  for (const budget of [1_500, 1_501, 1_502, 1_503, 1_800, 2_048]) {
    const trimmed = buildFeishuDecisionCard({
      decision: singleOversized,
      localUrl: 'http://127.0.0.1:8787/#decision=decision%3Asingle',
      mode: 'closed',
      summaryText: '已由本机决策收件箱批准',
    }, { maxBytes: budget });
    const bytes = Buffer.byteLength(JSON.stringify(trimmed), 'utf8');
    assert.ok(bytes <= budget, `expected trimmed card ${bytes} <= budget ${budget}`);
  }
});

test('10. Legacy 【自动档升级原因】 prefix lifts cleanly into independent escalation block and pinned status surface strips it', async t => {
  const decision = makeDecision({
    summary: '【自动档升级原因】触发了外部接口副作用\nFirst legacy finding.\nSecond legacy detail line.',
  });
  const card = buildFeishuDecisionCard({
    decision,
    localUrl: 'http://127.0.0.1:8787/#decision=decision%3Alegacy-esc',
    mode: 'open',
    buttons: [{ name: 'btn_approve', label: '按推荐批准', type: 'primary', value: {} }],
  }) as unknown as CompactDecisionCardShape;

  assert.deepEqual(card.header.text_tag_list, [
    { tag: 'text_tag', text: { tag: 'plain_text', content: '自动档升级' }, color: 'orange' },
  ]);
  assert.match(elementById(card, 'card_escalation')?.content ?? '', /触发了外部接口副作用/);
  assert.doesNotMatch(elementById(card, 'card_lead')?.content ?? '', /自动档升级原因/);
  assert.doesNotMatch(elementById(card, 'card_legacy_body')?.content ?? '', /自动档升级原因/);

  const fx = await createRuntimeFixture(t, { statusSurfaceEnabled: true });
  await fx.runtime.decisions.requestDecision({
    projectId: 'proj-1',
    businessTaskId: fx.businessTask.id,
    coordinatorId: fx.coord.id,
    kind: 'review',
    reviewStage: 'scope',
    title: 'Expand cache scope',
    summary: '【自动档升级原因】需要扩大修改范围\n**First** `step` in migration.',
    recommendation: 'Approve scope expansion.',
    requestId: 'req-ss-esc',
  });
  await fx.runtime.decisions.drain();
  await fx.runtime.statusSurface.reconcileProject('proj-1');

  const feishu = fx.feishu as FeishuFake;
  const statusCardJson = feishu.statusCardsCreated.at(-1)?.cardJson ?? '';
  assert.match(statusCardJson, /范围变更/);
  assert.match(statusCardJson, /First step in migration\./);
  assert.doesNotMatch(statusCardJson, /自动档升级原因/);
});

test('11. Terminal header matrix, FeishuDecisionChannel localUrl forwarding, untruncated closure summary, and 429 error mapping', async t => {
  const harness = createCardkitHarness();
  const adapter = new FeishuAdapter(FEISHU_OPTIONS, {
    api: harness.api,
    cardkit: harness.cardkit,
    cardkitNative: true,
    socket: harness.socket,
  });

  const cases: Array<{
    label: string;
    patch: Partial<DecisionInterrupt>;
    expectedTemplate: 'green' | 'grey';
    expectedTag: string;
  }> = [
    { label: 'approve', patch: { status: 'resolved', resolutionAction: 'approve' }, expectedTemplate: 'green', expectedTag: '已批准' },
    { label: 'approve_with_edits', patch: { status: 'resolved', resolutionAction: 'approve_with_edits' }, expectedTemplate: 'green', expectedTag: '带意见批准' },
    { label: 'answer', patch: { kind: 'question', status: 'resolved', resolutionAction: 'answer' }, expectedTemplate: 'green', expectedTag: '已答复' },
    { label: 'reject', patch: { status: 'resolved', resolutionAction: 'reject' }, expectedTemplate: 'grey', expectedTag: '已打回' },
    { label: 'resolved-null', patch: { status: 'resolved', resolutionAction: null }, expectedTemplate: 'green', expectedTag: '已处理' },
    { label: 'superseded', patch: { status: 'superseded' }, expectedTemplate: 'grey', expectedTag: '已作废' },
    { label: 'cancelled', patch: { status: 'cancelled' }, expectedTemplate: 'grey', expectedTag: '已取消' },
  ];

  for (let i = 0; i < cases.length; i++) {
    const c = cases[i]!;
    await adapter.closeDecisionCard({
      cardId: `ck_m_${i}`,
      sequence: i + 1,
      uuid: `u-m-${i}`,
      decision: makeDecision(c.patch),
      summaryText: `receipt-${c.label}`,
      localUrl: 'http://127.0.0.1:8787/#decision=decision%3Atest-1',
    });
    const updated = JSON.parse(harness.updatedCards.at(-1)!.data) as CompactDecisionCardShape;
    assert.equal(updated.header.template, c.expectedTemplate, `${c.label} template`);
    assert.notEqual(updated.header.template, 'orange', `${c.label} must never leave orange residual`);
    assert.equal(updated.header.text_tag_list?.[0]?.text.content, c.expectedTag, `${c.label} tag`);
    assert.equal(elementById(updated, 'card_actions'), undefined);
    assert.match(
      elementById(updated, 'card_receipt')?.content ?? '',
      new RegExp(`receipt-${c.label.replace(/_/g, '\\\\_')}`),
    );
  }

  // HTTP 429 in card.update maps to FeishuRateLimitError with retryAfterMs.
  harness.setUpdateImpl(async () => {
    const err = new Error('Too many requests') as Error & { response: unknown };
    err.response = {
      status: 429,
      headers: { 'x-ogw-ratelimit-reset': '12' },
      data: { code: 99991400, msg: 'rate limited' },
    };
    throw err;
  });
  await assert.rejects(
    adapter.closeDecisionCard({
      cardId: 'ck_429',
      sequence: 1,
      uuid: 'u-429',
      decision: makeDecision({ status: 'resolved', resolutionAction: 'approve' }),
      summaryText: 'done',
    }),
    err => err instanceof FeishuRateLimitError && err.retryAfterMs === 12_000,
  );

  // formatDecisionClosureSummary preserves long notes/options/reasons without fixed-char truncation.
  const longNote = `${'保留完整审批意见内容 '.repeat(10)}NOTE_END`;
  const longOption = `${'完整选项名称 '.repeat(8)}OPT_END`;
  const resolvedSummary = formatDecisionClosureSummary(makeDecision({
    kind: 'question',
    status: 'resolved',
    resolutionAction: 'answer',
    resolvedChannel: 'feishu_card',
    resolutionOption: 'opt-long',
    options: [{ id: 'opt-long', title: longOption }],
    resolutionNote: longNote,
  }));
  assert.ok(resolvedSummary.includes('OPT_END'));
  assert.ok(resolvedSummary.includes('NOTE_END'));

  const cancelledSummary = formatDecisionClosureSummary(makeDecision({
    status: 'cancelled',
    resolutionNote: `${'取消原因详情 '.repeat(12)}CANCEL_END`,
  }));
  assert.ok(cancelledSummary.includes('CANCEL_END'));

  // FeishuDecisionChannel.closeDelivery forwards localUrl to FeishuPort.closeDecisionCard.
  const fx = await createRuntimeFixture(t);
  const feishu = fx.feishu as FeishuFake;
  const channel = new FeishuDecisionChannel(fx.config, fx.runtime.store, feishu);
  const decision = makeDecision({
    id: 'decision:chan-1',
    status: 'resolved',
    resolutionAction: 'approve',
    resolvedChannel: 'local_web',
  });
  await channel.closeDelivery(decision, {
    decisionId: decision.id,
    channel: 'feishu_card',
    targetKey: 'chat:oc_coord_1:gen:1',
    externalCardId: 'ck_chan_1',
    externalMessageId: 'om_chan_1',
    sequence: 0,
    state: 'closing',
    consecutiveFailures: 0,
    nextRetryAt: null,
    lastError: null,
    updatedAt: 10_000,
  });
  assert.equal(
    feishu.decisionCardsClosed.at(-1)?.localUrl,
    'http://127.0.0.1:8787/#decision=decision%3Achan-1',
  );
});

test('12. Multi-option review card renders select_static, requires explicit selection on approve, supports option+note edits, and allows reject without option', async t => {
  const harness = createCardkitHarness();
  const adapter = new FeishuAdapter(FEISHU_OPTIONS, {
    api: harness.api,
    cardkit: harness.cardkit,
    cardkitNative: true,
    socket: harness.socket,
  });
  const fx = await createRuntimeFixture(t, { adapter });

  const coordThread = await fx.codex.createThread({ cwd: fx.dir, instructions: 'coord', role: 'coordinator' });
  const coordTask = fx.runtime.store.actors.task(fx.coord.id);
  coordTask.threadId = coordThread;
  coordTask.threadBackend = 'codex';
  coordTask.status = 'idle';
  coordTask.executionStatus = 'idle';
  fx.runtime.store.actors.saveTask(coordTask);

  const cardErrors: unknown[] = [];
  const origStart = adapter.start.bind(adapter);
  adapter.start = (onMessage, onError, onAction, onReconnect, onDecisionAction) =>
    origStart(
      onMessage,
      err => {
        cardErrors.push(err);
        onError(err);
      },
      onAction,
      onReconnect,
      onDecisionAction,
    );

  await fx.runtime.start();

  // Case 1: approve option 2 after empty-selection guard
  const dec1 = await fx.runtime.decisions.requestDecision({
    projectId: 'proj-1',
    businessTaskId: fx.businessTask.id,
    coordinatorId: fx.coord.id,
    kind: 'review',
    reviewStage: 'plan',
    title: 'Choose sync transport',
    brief: {
      headline: 'Pick transport for remote card sync.',
      recommendedOptionId: 'opt-1',
    },
    recommendation: 'Use WebSocket for lowest latency.',
    options: [
      { id: 'opt-1', title: 'WebSocket streaming' },
      { id: 'opt-2', title: '选项 2：HTTP long polling' },
    ],
    requestId: 'req-multi-opt-1',
  });
  await fx.runtime.decisions.drain();

  assert.equal(harness.createdCards.length, 1);
  const card1 = JSON.parse(harness.createdCards[0]!.data) as CompactDecisionCardShape;
  const form1 = elementById(card1, 'card_actions');
  assert.equal(form1?.tag, 'form');
  const selectEl = form1?.elements?.[0];
  assert.equal(selectEl?.tag, 'select_static');
  assert.equal(selectEl?.element_id, 'card_option_select');
  assert.equal(selectEl?.name, 'decision_option');
  assert.equal(selectEl?.required, false);
  assert.equal(selectEl?.width, 'fill');
  assert.deepEqual(selectEl?.options, [
    { text: { tag: 'plain_text', content: '选项 1（推荐）：WebSocket streaming' }, value: 'opt-1' },
    { text: { tag: 'plain_text', content: '选项 2：HTTP long polling' }, value: 'opt-2' },
  ]);
  const noteInput1 = form1?.elements?.[1];
  assert.equal(noteInput1?.tag, 'input');
  assert.equal(noteInput1?.placeholder?.content, '可选：补充说明、微调意见或打回原因');

  const buttons1 = extractCardButtons(card1);
  assert.equal(buttons1.length, 2);
  assert.equal(buttons1[0]?.name, 'btn_approve');
  assert.equal(buttons1[0]?.text?.content, '按所选批准');
  assert.equal(buttons1[0]?.type, 'primary_filled');
  assert.equal(buttons1[1]?.name, 'btn_reject');
  assert.equal(buttons1[1]?.text?.content, '打回');
  assert.equal(buttons1[1]?.type, 'danger');

  const approveToken1 = buttons1[0]!.behaviors![0]!.value.agent_loop_decision;
  const errorsBefore = cardErrors.length;

  // Empty selection returns warning toast, does not report error, does not resolve or wake coordinator.
  const emptySelectRes = await harness.invokeCardAction({
    operator: { open_id: OWNER_ID },
    context: { open_chat_id: 'oc_coord_1', open_message_id: 'om_msg_1' },
    action: {
      tag: 'button',
      value: { agent_loop_decision: approveToken1 },
      form_value: { decision_option: '', decision_note: '' },
    },
  });
  assert.deepEqual(emptySelectRes, {
    toast: { type: 'warning', content: '请先在上方下拉框中选择要采用的方案' },
  });
  assert.equal(cardErrors.length, errorsBefore);
  assert.equal(fx.runtime.store.decisions.getById(dec1.decision.id)?.status, 'open');
  assert.equal(fx.runtime.store.mailbox.inputs(fx.coord.id, { origin: 'user' }).length, 0);
  assert.equal(fx.codex.starts.length, 0);

  // Selecting option 2 resolves with action='approve', optionId='opt-2', wakes coordinator, closes card with option 2.
  const pickOpt2Res = await harness.invokeCardAction({
    operator: { open_id: OWNER_ID },
    context: { open_chat_id: 'oc_coord_1', open_message_id: 'om_msg_1' },
    action: {
      tag: 'button',
      value: { agent_loop_decision: approveToken1 },
      form_value: { decision_option: 'opt-2' },
    },
  });
  assert.deepEqual(pickOpt2Res, {
    toast: { type: 'success', content: '决定已接收，正在唤醒协调者继续推进' },
  });
  await fx.runtime.decisions.drain();
  await fx.runtime.lanes.drain();

  const resolved1 = fx.runtime.store.decisions.getById(dec1.decision.id)!;
  assert.equal(resolved1.status, 'resolved');
  assert.equal(resolved1.resolutionAction, 'approve');
  assert.equal(resolved1.resolutionOption, 'opt-2');
  assert.equal(resolved1.resolutionNote, null);
  const mailbox1 = fx.runtime.store.mailbox.inputs(fx.coord.id, { origin: 'user' }).at(-1)!;
  assert.match(mailbox1.message.text, /option: opt-2 \(选项 2：HTTP long polling\)/);
  assert.equal(fx.codex.starts.length, 1);
  const closedCard1 = JSON.parse(harness.updatedCards.at(-1)!.data) as CompactDecisionCardShape;
  assert.match(elementById(closedCard1, 'card_receipt')?.content ?? '', /选项 2：HTTP long polling/);

  // Case 2: option 2 + non-empty note resolves as approve_with_edits with optionId and note.
  const dec2 = await fx.runtime.decisions.requestDecision({
    projectId: 'proj-1',
    businessTaskId: fx.businessTask.id,
    coordinatorId: fx.coord.id,
    kind: 'review',
    reviewStage: 'plan',
    title: 'Choose cache backend',
    summary: 'Compare in-memory and SQLite cache backends.',
    recommendation: 'Option 1.',
    options: [
      { id: 'opt-1', title: 'In-memory' },
      { id: 'opt-2', title: 'SQLite cache' },
    ],
    requestId: 'req-multi-opt-2',
  });
  await fx.runtime.decisions.drain();
  const card2 = JSON.parse(harness.createdCards[1]!.data) as CompactDecisionCardShape;
  const approveToken2 = extractCardButtons(card2)[0]!.behaviors![0]!.value.agent_loop_decision;
  const opt2WithNoteRes = await harness.invokeCardAction({
    operator: { open_id: OWNER_ID },
    context: { open_chat_id: 'oc_coord_1', open_message_id: 'om_msg_2' },
    action: {
      tag: 'button',
      value: { agent_loop_decision: approveToken2 },
      form_value: { decision_option: 'opt-2', decision_note: '  加 60s TTL 过期  ' },
    },
  });
  assert.deepEqual(opt2WithNoteRes, {
    toast: { type: 'success', content: '决定已接收，正在唤醒协调者继续推进' },
  });
  await fx.runtime.decisions.drain();
  const resolved2 = fx.runtime.store.decisions.getById(dec2.decision.id)!;
  assert.equal(resolved2.resolutionAction, 'approve_with_edits');
  assert.equal(resolved2.resolutionOption, 'opt-2');
  assert.equal(resolved2.resolutionNote, '加 60s TTL 过期');

  // Case 3: reject succeeds without selecting an option and does not record optionId.
  const dec3 = await fx.runtime.decisions.requestDecision({
    projectId: 'proj-1',
    businessTaskId: fx.businessTask.id,
    coordinatorId: fx.coord.id,
    kind: 'review',
    reviewStage: 'plan',
    title: 'Choose deploy target',
    summary: 'Select staging or canary rollout target.',
    recommendation: 'Option 1.',
    options: [
      { id: 'opt-1', title: 'Staging' },
      { id: 'opt-2', title: 'Canary' },
    ],
    requestId: 'req-multi-opt-3',
  });
  await fx.runtime.decisions.drain();
  const card3 = JSON.parse(harness.createdCards[2]!.data) as CompactDecisionCardShape;
  const rejectToken3 = extractCardButtons(card3).find(b => b.name === 'btn_reject')!.behaviors![0]!.value.agent_loop_decision;
  const rejectRes = await harness.invokeCardAction({
    operator: { open_id: OWNER_ID },
    context: { open_chat_id: 'oc_coord_1', open_message_id: 'om_msg_3' },
    action: {
      tag: 'button',
      value: { agent_loop_decision: rejectToken3 },
      form_value: { decision_option: 'opt-2', decision_note: '先补充压测报告' },
    },
  });
  assert.deepEqual(rejectRes, {
    toast: { type: 'success', content: '决定已接收，正在唤醒协调者继续推进' },
  });
  await fx.runtime.decisions.drain();
  const resolved3 = fx.runtime.store.decisions.getById(dec3.decision.id)!;
  assert.equal(resolved3.resolutionAction, 'reject');
  assert.equal(resolved3.resolutionOption, null);
  assert.equal(resolved3.resolutionNote, '先补充压测报告');
});

test('13. Pure review card enforces explicit edits button validation while preserving legacy token compatibility', async () => {
  const harness = createCardkitHarness();
  const adapter = new FeishuAdapter(FEISHU_OPTIONS, {
    api: harness.api,
    cardkit: harness.cardkit,
    cardkitNative: true,
    socket: harness.socket,
  });

  const decision = makeDecision({
    id: 'decision:pure-review-1',
    kind: 'review',
    options: [],
  });
  await adapter.sendDecisionCard({
    chatId: 'oc_coord_1',
    decision,
    localUrl: 'http://127.0.0.1:8787/#decision=decision%3Apure-review-1',
  });

  const card = JSON.parse(harness.createdCards[0]!.data) as CompactDecisionCardShape;
  const form = elementById(card, 'card_actions');
  assert.equal(form?.elements?.some(el => el.tag === 'select_static'), false);
  const noteInput = form?.elements?.find(el => el.tag === 'input');
  assert.equal(noteInput?.placeholder?.content, '可选：微调意见或打回原因（点「带意见批准」时必填）');

  const buttons = extractCardButtons(card);
  assert.deepEqual(
    buttons.map(b => ({ name: b.name, label: b.text?.content, type: b.type })),
    [
      { name: 'btn_approve', label: '按推荐批准', type: 'primary_filled' },
      { name: 'btn_approve_with_edits', label: '带意见批准', type: 'primary' },
      { name: 'btn_reject', label: '打回', type: 'danger' },
    ],
  );

  const approveToken = buttons[0]!.behaviors![0]!.value.agent_loop_decision;
  const editsToken = buttons[1]!.behaviors![0]!.value.agent_loop_decision;

  const received: FeishuDecisionCallbackAction[] = [];
  const errors: unknown[] = [];
  await adapter.start(
    async () => {},
    err => errors.push(err),
    async () => {},
    undefined,
    async action => {
      received.push(action);
      return { toastType: 'success', toastContent: 'ok' };
    },
  );

  // Clicking '带意见批准' with empty note returns warning toast and does not call onError.
  const emptyEditsRes = await harness.invokeCardAction({
    operator: { open_id: OWNER_ID },
    context: { open_chat_id: 'oc_coord_1', open_message_id: 'om_msg_1' },
    action: {
      tag: 'button',
      value: { agent_loop_decision: editsToken },
      form_value: { decision_note: '   ' },
    },
  });
  assert.deepEqual(emptyEditsRes, {
    toast: { type: 'warning', content: '请先在输入框填写微调意见' },
  });
  assert.equal(errors.length, 0);
  assert.equal(received.length, 0);

  // Clicking '按推荐批准' with non-empty note returns warning toast and does not call onError.
  const approveWithNoteRes = await harness.invokeCardAction({
    operator: { open_id: OWNER_ID },
    context: { open_chat_id: 'oc_coord_1', open_message_id: 'om_msg_1' },
    action: {
      tag: 'button',
      value: { agent_loop_decision: approveToken },
      form_value: { decision_note: '请顺手更新文档' },
    },
  });
  assert.deepEqual(approveWithNoteRes, {
    toast: { type: 'warning', content: '检测到你已填写意见，请点「带意见批准」确认' },
  });
  assert.equal(errors.length, 0);
  assert.equal(received.length, 0);

  // Clicking '带意见批准' with non-empty note resolves as approve_with_edits.
  const validEditsRes = await harness.invokeCardAction({
    operator: { open_id: OWNER_ID },
    context: { open_chat_id: 'oc_coord_1', open_message_id: 'om_msg_1' },
    action: {
      tag: 'button',
      value: { agent_loop_decision: editsToken },
      form_value: { decision_note: '请顺手更新文档' },
    },
  });
  assert.deepEqual(validEditsRes, { toast: { type: 'success', content: 'ok' } });
  assert.equal(received.length, 1);
  assert.equal(received[0]?.action, 'approve_with_edits');
  assert.equal(received[0]?.note, '请顺手更新文档');

  // Pre-upgrade legacy token (without explicitEditsButton) still promotes approve + note -> approve_with_edits.
  const legacyAdapter = new FeishuAdapter(FEISHU_OPTIONS, { api: harness.api });
  await legacyAdapter.sendDecisionCard({
    chatId: 'oc_coord_1',
    decision,
    localUrl: 'http://127.0.0.1:8787/#decision=decision%3Apure-review-1',
  });
  const legacyCardMsg = JSON.parse(harness.createdMessages.at(-1)!.content) as {
    elements: Array<{ tag: string; actions?: Array<{ text: { content: string }; type: string; value: { agent_loop_decision: string } }> }>;
  };
  const legacyActions = legacyCardMsg.elements.at(-1)?.actions ?? [];
  assert.equal(legacyActions.length, 2);
  assert.equal(legacyActions[0]?.text.content, '按推荐批准');
  assert.equal(legacyActions[0]?.type, 'primary');
  const legacyToken = legacyActions[0]!.value.agent_loop_decision;
  const legacyParsed = parseDecisionAction({
    operator: { open_id: OWNER_ID },
    context: { open_chat_id: 'oc_coord_1', open_message_id: 'om_legacy_1' },
    action: {
      tag: 'button',
      value: { agent_loop_decision: legacyToken },
      form_value: { decision_note: '旧卡片补充意见' },
    },
  }, FEISHU_OPTIONS);
  assert.equal(legacyParsed?.action, 'approve_with_edits');
  assert.equal(legacyParsed?.note, '旧卡片补充意见');

  // buildLegacyFeishuDecisionCard maps primary_filled -> primary for v1 compatibility.
  const v1Mapped = buildLegacyFeishuDecisionCard({
    decision,
    mode: 'open',
    buttons: [{ name: 'btn_approve', label: '按推荐批准', type: 'primary_filled', value: { k: 1 } }],
  }) as { elements: Array<{ actions?: Array<{ type: string }> }> };
  assert.equal(v1Mapped.elements.at(-1)?.actions?.[0]?.type, 'primary');
});

test('14. SBAR product_rule_conflict card renders contrastive root cause and IBIS without repeating headline or （推荐） markers', async t => {
  const harness = createCardkitHarness();
  const adapter = new FeishuAdapter(FEISHU_OPTIONS, {
    api: harness.api,
    cardkit: harness.cardkit,
    cardkitNative: true,
    socket: harness.socket,
  });
  const fx = await createRuntimeFixture(t, { adapter });

  const { decision } = await fx.runtime.decisions.requestDecision({
    projectId: 'proj-1',
    businessTaskId: fx.businessTask.id,
    coordinatorId: fx.coord.id,
    kind: 'review',
    reviewStage: 'plan',
    title: '固定框线高级规则判定冲突',
    brief: {
      category: 'product_rule_conflict',
      headline: '冗余旧 headline 不应在 SBAR 卡重复渲染',
      situation: {
        observedPhenomenon: '固定框线模式下超限点数与偏差总和存在两种组合口径',
        scenarioCues: ['固定框线模式'],
        businessContext: '影响通过率统计',
      },
      contrastiveRootCause: {
        scenario: '仅点数超限',
        currentBehavior: '当前要求两者同时超限（AND）',
        expectedBehavior: '工单期望任一超限即失败（OR）',
        divergence: 'AND 与 OR 组合语义冲突',
      },
      ibis: {
        issue: '应保持 AND 还是改为 OR',
        positions: [
          { label: '维持 AND', stance: '与现行序列一致', supportingEvidence: ['既有回归通过'] },
          { label: '改用 OR', stance: '对齐工单描述', supportingEvidence: ['手工用例断言'] },
        ],
        unverifiedBoundaries: [],
        evidenceSnapshotAt: '2026-12-18T03:44:00Z',
      },
      recommendedOptionId: 'opt-and',
    },
    recommendation: '建议先由产品负责人确认口径。',
    options: [
      {
        id: 'opt-and',
        title: '维持现行 AND 语义（推荐）',
        businessConsequence: '不破坏现有产线配置',
        engineeringConsequence: '零改动',
      },
      {
        id: 'opt-or',
        title: '改用 OR 短路语义',
        businessConsequence: '历史模板需重新校核',
        engineeringConsequence: '需改判定器及多条回归',
      },
    ],
    requestId: 'req-feishu-sbar-prc',
  });

  await adapter.sendDecisionCard({
    chatId: 'oc_coord_1',
    decision,
    localUrl: 'http://127.0.0.1:8787/#decision=' + encodeURIComponent(decision.id),
  });

  assert.equal(harness.createdCards.length, 1);
  const createdCard = JSON.parse(harness.createdCards[0]!.data) as CompactDecisionCardShape;
  assert.ok(
    createdCard.header.text_tag_list?.some(tag => tag.text.content === '产品规则冲突'),
    'Expected 产品规则冲突 header tag',
  );
  const lead = elementById(createdCard, 'card_lead')?.content ?? '';
  assert.match(lead, /固定框线模式下超限点数与偏差总和存在两种组合口径/);
  assert.doesNotMatch(lead, /冗余旧 headline/);
  assert.match(elementById(createdCard, 'card_sbar_contrast')?.content ?? '', /AND 与 OR 组合语义冲突/);
  assert.match(elementById(createdCard, 'card_sbar_ibis')?.content ?? '', /应保持 AND 还是改为 OR/);

  const optionsText = elementById(createdCard, 'card_options')?.content ?? '';
  assert.doesNotMatch(optionsText, /（推荐）/);
  const formEl = elementById(createdCard, 'card_actions');
  const selectEl = formEl?.elements?.[0];
  assert.equal(selectEl?.element_id, 'card_option_select');
  assert.deepEqual(selectEl?.options, [
    { text: { tag: 'plain_text', content: '选项 1：维持现行 AND 语义' }, value: 'opt-and' },
    { text: { tag: 'plain_text', content: '选项 2：改用 OR 短路语义' }, value: 'opt-or' },
  ]);

  assert.throws(
    () => buildFeishuDecisionCard({
      decision,
      mode: 'open',
      buttons: [{ name: 'btn_approve', label: '按所选批准', type: 'primary_filled', value: { k: 1 } }],
      select: {
        elementId: 'decision_option_select',
        name: 'decision_option',
        placeholder: '请选择…',
        options: [{ label: '选项 1', value: 'opt-and' }],
      },
    }),
    /element_id/,
  );
});
