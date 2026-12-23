import assert from 'node:assert/strict';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { EventDispatcher } from '@larksuiteoapi/node-sdk';
import { z } from 'zod';
import { FeishuAdapter, type FeishuDependencies, type FeishuOptions } from '../src/adapters/feishu.js';
import { applyReloadableConfig, configSchema, type Config } from '../src/config.js';
import { ControlPlaneRuntime } from '../src/control/runtime.js';
import { createIntakeRulesController } from '../src/dashboard/intake-rules.js';
import { startDashboard } from '../src/dashboard/server.js';
import {
  businessTaskSchema,
  decisionInterruptSchema,
  type BusinessSourceSelector,
  type BusinessTask,
  type PendingRequest,
  type SbarDecisionBrief,
} from '../src/domain.js';
import { FeishuRateLimitError } from '../src/ports.js';
import { ControlPlaneStore } from '../src/storage/index.js';
import { coordinatorGroupMessageMaxChars, type ProjectAction } from '../src/tools.js';
import { CodexFake, GitHubFake, issue } from './fakes.js';
import { testExecution } from './test-config.js';

const OWNER_ID = 'ou_owner_e2e';
const APP_ID = 'cli_e2e_app';
const APP_SECRET = 'e2e-feishu-app-secret';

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
      scenario: `Verify ${observedPhenomenon}`,
      currentBehavior: 'Awaiting human confirmation at current checkpoint.',
      expectedBehavior: 'Proceed once owner approves or clarifies.',
      divergence: `Checkpoint requires ${category} confirmation before next step.`,
    },
    ibis: {
      issue: `Confirm handling for: ${observedPhenomenon}`,
      positions: [
        {
          id: 'pos-proceed',
          label: 'Proceed with proposal',
          stance: 'Continue execution under current proposal.',
          supportingEvidence: ['Verified in test run'],
        },
      ],
      unverifiedBoundaries: [],
      evidenceSnapshotAt: 1_700_000_000_000,
    },
    ...overrides,
  };
}

interface CardNode {
  tag: string;
  element_id?: string;
  name?: string;
  content?: string;
  elements?: Array<{
    tag: string;
    name?: string;
    columns?: Array<{
      elements: Array<{
        tag: string;
        name?: string;
        behaviors?: Array<{ type: string; value: { agent_loop_decision?: string; agent_loop_approval?: string } }>;
      }>;
    }>;
  }>;
}

interface CardJsonShape {
  schema?: string;
  header?: { title?: { content?: string }; template?: string; text_tag_list?: Array<{ text: { content: string } }> };
  body?: { elements?: CardNode[] };
}

function createRealFeishuCardkitHarness(ownerId = OWNER_ID) {
  let chatSeq = 0;
  let cardSeq = 0;
  let msgSeq = 0;
  const chats = new Map<string, { chat_id: string; name: string; description: string }>();
  const createdCards: Array<{ cardId: string; raw: string; parsed: CardJsonShape }> = [];
  const updatedCards: Array<{ cardId: string; sequence: number; raw: string; parsed: CardJsonShape }> = [];
  const createdMessages: Array<{ messageId: string; receive_id: string; msg_type: string; content: string }> = [];
  const patchedElements: Array<{ cardId: string; elementId: string; content: string; sequence: number }> = [];
  const deletedElements: Array<{ cardId: string; elementId: string; sequence: number }> = [];
  const topNotices: Array<{ chatId: string; messageId: string }> = [];
  const cardByMessageId = new Map<string, string>();
  let dispatcherRef: EventDispatcher | null = null;
  let updateErrorOnce: { cardId: string; error: Error } | null = null;

  const api: NonNullable<FeishuDependencies['api']> = {
    chat: {
      list: async () => ({
        code: 0,
        data: {
          items: [...chats.values()].map(item => ({ chat_id: item.chat_id, description: item.description, name: item.name })),
          has_more: false,
        },
      }),
      get: async payload => {
        const chatId = payload?.path?.chat_id ?? '';
        assert.ok(chats.has(chatId), `Unknown chat ${chatId}`);
        return { code: 0, data: { chat_status: 'normal', owner_id: ownerId, chat_mode: 'group', chat_type: 'private' } };
      },
      create: async payload => {
        const chatId = `oc_e2e_${++chatSeq}`;
        const name = payload?.data?.name ?? 'Group';
        const description = payload?.data?.description ?? '';
        chats.set(chatId, { chat_id: chatId, name, description });
        return { code: 0, data: { chat_id: chatId } };
      },
    },
    chatTopNotice: {
      putTopNotice: async payload => {
        const chatId = payload?.path?.chat_id ?? '';
        const notice = payload?.data?.chat_top_notice?.[0];
        if (notice?.message_id) {
          topNotices.push({ chatId, messageId: notice.message_id });
        }
        return { code: 0, data: {} };
      },
    },
    message: {
      list: async () => ({ code: 0, data: { items: [], has_more: false } }),
      create: async payload => {
        const messageId = `om_e2e_${++msgSeq}`;
        const content = payload!.data.content;
        createdMessages.push({
          messageId,
          receive_id: payload!.data.receive_id,
          msg_type: payload!.data.msg_type,
          content,
        });
        if (payload!.data.msg_type === 'interactive') {
          try {
            const parsed = JSON.parse(content) as { type?: string; data?: { card_id?: string } };
            if (parsed.type === 'card' && parsed.data?.card_id) {
              cardByMessageId.set(messageId, parsed.data.card_id);
            }
          } catch {}
        }
        return { code: 0, data: { message_id: messageId } };
      },
    },
    messageResource: {
      get: async () => {
        throw new Error('unused');
      },
    },
  };

  const cardkit: NonNullable<FeishuDependencies['cardkit']> = {
    card: {
      create: async payload => {
        const cardId = `ck_e2e_${++cardSeq}`;
        const raw = String(payload?.data?.data ?? '{}');
        createdCards.push({ cardId, raw, parsed: JSON.parse(raw) as CardJsonShape });
        return { code: 0, data: { card_id: cardId } };
      },
      idConvert: async payload => {
        const messageId = payload?.data?.message_id ?? '';
        return { code: 0, data: { card_id: cardByMessageId.get(messageId) ?? 'ck_unknown' } };
      },
      update: async payload => {
        const cardId = payload?.path?.card_id ?? '';
        if (updateErrorOnce && updateErrorOnce.cardId === cardId) {
          const err = updateErrorOnce.error;
          updateErrorOnce = null;
          throw err;
        }
        const raw = String(payload?.data?.card?.data ?? '{}');
        updatedCards.push({
          cardId,
          sequence: payload?.data?.sequence ?? 0,
          raw,
          parsed: JSON.parse(raw) as CardJsonShape,
        });
        return { code: 0, data: {} };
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
        });
        return { code: 0, data: {} };
      },
      delete: async payload => {
        deletedElements.push({
          cardId: payload?.path?.card_id ?? '',
          elementId: payload?.path?.element_id ?? '',
          sequence: payload?.data?.sequence ?? -1,
        });
        return { code: 0, data: {} };
      },
    },
  };

  const socket: NonNullable<FeishuDependencies['socket']> = {
    start: async ({ eventDispatcher }) => {
      dispatcherRef = eventDispatcher;
    },
    close: () => {
      dispatcherRef = null;
    },
  };

  const options: FeishuOptions = {
    appId: APP_ID,
    appSecret: APP_SECRET,
    userOpenId: ownerId,
  };

  const createAdapter = () =>
    new FeishuAdapter(options, {
      api,
      cardkit,
      cardkitNative: true,
      socket,
    });

  const invokeCardAction = (event: unknown, eventId = `evt-card-${Date.now()}-${Math.random()}`) => {
    assert.ok(dispatcherRef, 'Feishu socket must be started before invoking card action');
    return dispatcherRef.invoke(
      { schema: '2.0', header: { event_type: 'card.action.trigger', event_id: eventId }, event },
      { needCheck: false },
    );
  };

  const invokeMessage = (event: {
    messageId: string;
    chatId: string;
    text: string;
    senderOpenId?: string;
    chatType?: 'group' | 'p2p';
    createTimeMs?: number;
  }) => {
    assert.ok(dispatcherRef, 'Feishu socket must be started before invoking message');
    return dispatcherRef.invoke(
      {
        schema: '2.0',
        header: { event_type: 'im.message.receive_v1', event_id: `evt-msg-${event.messageId}` },
        event: {
          sender: { sender_type: 'user', sender_id: { open_id: event.senderOpenId ?? ownerId } },
          message: {
            message_id: event.messageId,
            chat_id: event.chatId,
            chat_type: event.chatType ?? 'group',
            create_time: String(event.createTimeMs ?? Date.now()),
            message_type: 'text',
            content: JSON.stringify({ text: event.text }),
          },
        },
      },
      { needCheck: false },
    );
  };

  const decisionTokensForCard = (cardId: string): Array<{ name?: string; token: string }> => {
    const card = createdCards.find(item => item.cardId === cardId);
    assert.ok(card, `Card ${cardId} not found`);
    const formEl = card.parsed.body?.elements?.find(el => el.element_id === 'card_actions');
    const columns = formEl?.elements?.find(el => el.tag === 'column_set')?.columns ?? [];
    return columns.map(col => ({
      name: col.elements[0]?.name,
      token: col.elements[0]?.behaviors?.[0]?.value.agent_loop_decision ?? '',
    }));
  };

  const messageIdForCard = (cardId: string): string => {
    const found = [...cardByMessageId.entries()].find(([, cid]) => cid === cardId);
    assert.ok(found, `Message for card ${cardId} not found`);
    return found[0];
  };

  return {
    createAdapter,
    invokeCardAction,
    invokeMessage,
    decisionTokensForCard,
    messageIdForCard,
    chats,
    createdCards,
    updatedCards,
    createdMessages,
    patchedElements,
    deletedElements,
    topNotices,
    failNextCardUpdateOnce(cardId: string, error: Error) {
      updateErrorOnce = { cardId, error };
    },
  };
}

function extractCsrfToken(html: string): string {
  const match = /<meta\s+name="agent-loop-local-token"\s+content="([^"]+)"/i.exec(html);
  assert.ok(match?.[1], 'Expected agent-loop-local-token meta tag in loopback HTML');
  return match[1];
}

function sendRawHttp(
  urlString: string,
  options: {
    method: string;
    headers?: Record<string, string>;
    body?: string;
  },
): Promise<{ status: number; headers: IncomingMessage['headers']; body: string }> {
  return new Promise((done, reject) => {
    const req = httpRequest(
      urlString,
      {
        method: options.method,
        headers: options.headers,
      },
      res => {
        const chunks: Buffer[] = [];
        res.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on('end', () => {
          done({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

async function readSseUntil(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  predicate: (accumulated: string) => boolean,
  timeoutMs = 5_000,
): Promise<string> {
  const decoder = new TextDecoder();
  let accumulated = '';
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const remaining = Math.max(50, deadline - Date.now());
    const result = await Promise.race([
      reader.read(),
      new Promise<{ done: true; value: undefined }>(resolveTimeout => {
        setTimeout(() => resolveTimeout({ done: true, value: undefined }), remaining);
      }),
    ]);
    if (result.value) {
      accumulated += decoder.decode(result.value, { stream: true });
      if (predicate(accumulated)) return accumulated;
    }
    if (result.done) break;
  }
  return accumulated;
}

function parseSseEvents(raw: string): Array<{ event: string; data: unknown }> {
  const events: Array<{ event: string; data: unknown }> = [];
  for (const frame of raw.split('\n\n')) {
    const lines = frame.split('\n').filter(Boolean);
    if (lines.length === 0) continue;
    let eventName = 'message';
    const dataLines: string[] = [];
    for (const line of lines) {
      if (line.startsWith(':')) continue;
      if (line.startsWith('event: ')) eventName = line.slice(7).trim();
      else if (line.startsWith('data: ')) dataLines.push(line.slice(6));
    }
    if (dataLines.length > 0) {
      events.push({ event: eventName, data: JSON.parse(dataLines.join('\n')) });
    }
  }
  return events;
}

async function createE2EStack(t: TestContext, options: { decisionCardsEnabled?: boolean } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agent-loop-e2e-')));
  const projectDir = join(root, 'workspace');
  const dataDir = join(root, 'data');
  const configPath = join(root, 'config.json');
  await mkdir(projectDir, { recursive: true });
  await mkdir(dataDir, { recursive: true });

  const rawConfig = {
    dataDir,
    dashboard: { host: '0.0.0.0' as const, port: 8787 },
    execution: testExecution,
    pollIntervalMs: 60_000,
    executionPollMs: 60_000,
    feishu: {
      userOpenId: OWNER_ID,
      decisionCards: { enabled: options.decisionCardsEnabled ?? true },
      statusSurface: { enabled: true, pinTopNotice: true, debounceMs: 10, minUpdateIntervalMs: 10, urgentDebounceMs: 10 },
    },
    projects: [
      {
        id: 'proj-e2e',
        name: 'OpenTest E2E',
        directory: projectDir,
        repositories: [
          {
            name: 'example/repo',
            criteria: {
              states: ['open' as const],
              taskTypes: ['bug', 'feature'],
              labelsAny: [],
            },
          },
        ],
      },
    ],
  };
  await writeFile(configPath, JSON.stringify(rawConfig), 'utf8');
  const config: Config = configSchema.parse(rawConfig);

  const codex = new CodexFake();
  const github = new GitHubFake();
  const feishuHarness = createRealFeishuCardkitHarness();

  const createRuntimeAndDashboard = async (cfg: Config = config) => {
    const feishu = feishuHarness.createAdapter();
    const runtime = new ControlPlaneRuntime(cfg, { github, feishu, codex });
    const dashboard = await startDashboard({
      execution: runtime.execution,
      commands: runtime.commandPort(),
      dataDir: cfg.dataDir,
      host: '0.0.0.0',
      port: 0,
      intakeRules: createIntakeRulesController({
        config: cfg,
        configPath,
        hasGitHubToken: false,
      }),
    });
    return { runtime, dashboard, feishu };
  };

  let stack = await createRuntimeAndDashboard(config);
  const abortSse = new AbortController();

  t.after(async () => {
    abortSse.abort();
    await stack.dashboard.close();
    await stack.runtime.close();
    await rm(root, { recursive: true, force: true });
  });

  const coordinatorId = () => stack.runtime.store.projects.routing('proj-e2e')!.coordinatorTaskId;
  const action = (act: ProjectAction, caller = coordinatorId()) => stack.runtime.projectAction(caller, act);
  const dispatch = async (requestId: string, source: BusinessSourceSelector, prompt: string) =>
    z.object({ taskId: z.string(), businessTaskId: businessTaskSchema.shape.id }).parse(
      await action({
        action: 'dispatch',
        requestId,
        source,
        role: 'worker',
        prompt,
        execution: testExecution.worker,
      }),
    );

  return {
    root,
    projectDir,
    dataDir,
    configPath,
    config,
    codex,
    github,
    feishuHarness,
    abortSse,
    get runtime() { return stack.runtime; },
    get dashboard() { return stack.dashboard; },
    coordinatorId,
    action,
    dispatch,
    async restart(overrideConfig?: Config) {
      await stack.dashboard.close();
      await stack.runtime.close();
      stack = await createRuntimeAndDashboard(overrideConfig ?? config);
      return stack;
    },
  };
}

test('1. 3-task concurrent workflow across control plane, HTTP Command Channel, Feishu dual-end CardKit cards, SSE, and native approval', async t => {
  const fx = await createE2EStack(t);

  const bugIssue = issue(101, {
    id: 'iss-bug-101',
    repository: 'example/repo',
    title: 'Fix crash when sampling rate changes',
    nativeType: 'Bug',
    labels: ['bug'],
  });
  const featureIssue = issue(102, {
    id: 'iss-feat-102',
    repository: 'example/repo',
    title: 'Add batch channel calibration',
    nativeType: 'Feature',
    labels: ['enhancement'],
  });
  fx.github.sources = [bugIssue, featureIssue];

  await fx.runtime.start();

  const coordId = fx.coordinatorId();
  const coordTaskInitial = fx.runtime.store.actors.task(coordId);
  assert.ok(coordTaskInitial.chatId, 'Coordinator project group must be bound');
  assert.ok(coordTaskInitial.threadId, 'Coordinator thread must be active');
  const coordChatId = coordTaskInitial.chatId;

  // Verify pinned 0-token status surface card created and pinned in project group.
  await fx.runtime.statusSurface.reconcileProject('proj-e2e');
  const statusSurfaceRow = fx.runtime.store.statusSurfaces.get('proj-e2e');
  assert.ok(statusSurfaceRow?.cardId, 'Pinned status surface card must be provisioned');
  assert.ok(fx.feishuHarness.createdCards.some(c => c.cardId === statusSurfaceRow.cardId));
  assert.ok(fx.feishuHarness.topNotices.some(n => n.chatId === coordChatId));

  // Inject Task C manual owner message via FeishuIngress (im.message.receive_v1).
  await fx.feishuHarness.invokeMessage({
    messageId: 'om_owner_task_c',
    chatId: coordChatId,
    text: 'Run local hardware migration check and verify config',
  });
  await fx.runtime.tick();

  const manualInput = fx.runtime.store.mailbox.input(coordId, 'om_owner_task_c');
  assert.ok(manualInput, 'Owner Feishu message must land in coordinator mailbox');

  // Dispatch all 3 business tasks concurrently.
  const taskA = await fx.dispatch('disp-task-a', { kind: 'issue', issueId: bugIssue.id }, 'Fix crash silently under auto trust.');
  const taskB = await fx.dispatch('disp-task-b', { kind: 'issue', issueId: featureIssue.id }, 'Investigate and propose plan under supervised trust.');
  const taskC = await fx.dispatch('disp-task-c', { kind: 'input', inputId: manualInput.id }, 'Run migration command requiring native approval.');
  await fx.runtime.tick();

  assert.equal(fx.runtime.store.projects.getBusinessTask('proj-e2e', taskA.businessTaskId).trustLevel, 'auto');
  assert.equal(fx.runtime.store.projects.getBusinessTask('proj-e2e', taskB.businessTaskId).trustLevel, 'supervised');
  assert.equal(fx.runtime.store.projects.getBusinessTask('proj-e2e', taskC.businessTaskId).trustLevel, 'supervised');

  const workerA = fx.runtime.store.actors.task(taskA.taskId);
  const workerB = fx.runtime.store.actors.task(taskB.taskId);
  const workerC = fx.runtime.store.actors.task(taskC.taskId);
  assert.ok(workerA.threadId && workerB.threadId && workerC.threadId);

  // Obtain loopback CSRF token and open global SSE stream before decision events.
  const loopbackHtml = await (await fetch(fx.dashboard.url + '/')).text();
  const csrfToken = extractCsrfToken(loopbackHtml);
  const sseRes = await fetch(fx.dashboard.url + '/api/events', { signal: fx.abortSse.signal });
  assert.equal(sseRes.status, 200);
  assert.ok(sseRes.body);
  const sseReader = sseRes.body.getReader();

  // --- Task A (auto): silent execution -> managed artifact -> merge review -> local resolve -> Feishu card closed -> archive unblocked ---
  const groupMessagesBeforeTaskA = fx.feishuHarness.createdMessages.filter(
    m => m.receive_id === coordChatId && m.msg_type === 'text',
  ).length;
  const workerADir = workerA.contextDirectory;
  await mkdir(workerADir, { recursive: true });
  const artifactA = join(workerADir, 'bug-101-verification.md');
  await writeFile(artifactA, '# Verification Log\nAll 42 unit tests passed.\n', 'utf8');

  fx.codex.complete(workerA.threadId, 'Bug fixed and verified.');
  await fx.runtime.projectCall(workerA.id, {
    tool: 'send_agent_message',
    arguments: {
      requestId: 'wa-report-1',
      taskId: coordId,
      text: 'Fixed sampling rate crash and passed 42 tests. Full log in artifact.',
      references: [artifactA],
    },
  });
  await fx.action({
    action: 'complete_task',
    requestId: 'complete-worker-a',
    taskId: workerA.id,
    outcome: 'delivered',
    summary: 'Bug #101 fixed and verified',
    deliveryReferences: [artifactA],
  });
  // Verify zero routine progress spam into the coordinator group during auto execution.
  assert.equal(
    fx.feishuHarness.createdMessages.filter(m => m.receive_id === coordChatId && m.msg_type === 'text').length,
    groupMessagesBeforeTaskA,
  );

  // Set coordinator idle before creating & resolving Task A merge review so resolution wakes a fresh turn.
  await fx.runtime.lanes.drain();
  fx.codex.complete(coordTaskInitial.threadId, 'Waiting for merge review.');
  await fx.runtime.tick();

  const decAResp = z.object({
    decision: decisionInterruptSchema,
    created: z.boolean(),
  }).parse(await fx.action({
    action: 'request_decision',
    requestId: 'dec-a-merge',
    businessTaskId: taskA.businessTaskId,
    kind: 'review',
    reviewStage: 'merge',
    title: 'Merge fix for sampling rate crash (#101)',
    summary: 'Root cause fixed in sampler guard; 42 tests passed.',
    brief: makeSbarBrief('merge_gate', 'Sampler guard fix verified and ready to merge.'),
    recommendation: 'Approve merge to main.',
    artifacts: [artifactA],
  }));
  await fx.runtime.decisions.drain();
  const decAId = decAResp.decision.id;

  const decACard = fx.feishuHarness.createdCards.find(c => c.raw.includes('Merge fix for sampling rate crash'));
  assert.ok(decACard, 'Task A merge review card must be pushed to Feishu');
  assert.match(decACard.parsed.header?.title?.content ?? '', /合并把关 v1/);
  await fx.runtime.statusSurface.reconcileProject('proj-e2e');
  assert.ok(
    fx.feishuHarness.updatedCards.some(
      u => u.cardId === statusSurfaceRow.cardId && u.parsed.header?.template === 'orange',
    ),
    'Pinned status surface card must promote to urgent orange when a decision is open',
  );

  // Open decision MUST block archiving Task A.
  const btABefore = fx.runtime.store.projects.getBusinessTask('proj-e2e', taskA.businessTaskId);
  await assert.rejects(
    () => fx.action({
      action: 'set_business_task_lifecycle',
      requestId: 'archive-a-blocked',
      businessTaskId: taskA.businessTaskId,
      expectedVersion: btABefore.version,
      lifecycle: { kind: 'historical', outcome: 'delivered', summary: 'Should fail while open' },
    }),
    /open|resolve or cancel/i,
  );

  // Verify artifact preview endpoint & inbox exposure before resolving.
  const inboxBeforeA = await (await fetch(fx.dashboard.url + '/api/v1/inbox')).json();
  assert.equal(inboxBeforeA.openDecisions.length, 1);
  assert.equal(inboxBeforeA.openDecisions[0].id, decAId);
  const artifactHttp = await (await fetch(`${fx.dashboard.url}/api/artifacts?path=${encodeURIComponent(artifactA)}`)).json();
  assert.equal(artifactHttp.ok, true);
  assert.match(artifactHttp.content, /All 42 unit tests passed/);

  // Resolve Task A via local HTTP Command Channel.
  const coordStartsBeforeResolveA = fx.codex.starts.filter(s => s.threadId === coordTaskInitial.threadId).length;
  const resolveARes = await fetch(`${fx.dashboard.url}/api/v1/decisions/${encodeURIComponent(decAId)}/resolve`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-agentloop-token': csrfToken },
    body: JSON.stringify({ expectedVersion: 1, action: 'approve', idempotencyKey: 'e2e-resolve-a' }),
  });
  assert.equal(resolveARes.status, 200);
  await fx.runtime.decisions.drain();
  await fx.runtime.lanes.drain();

  // Verify Feishu card for Task A was closed atomically via CardKit card.update.
  const closedCardA = fx.feishuHarness.updatedCards.find(
    u => u.cardId === decACard.cardId && u.raw.includes('已由本机决策收件箱批准'),
  );
  assert.ok(closedCardA, 'Task A decision card must be closed via card.update');
  assert.equal(closedCardA.parsed.header?.template, 'green');
  assert.ok(!closedCardA.parsed.body?.elements?.some(el => el.element_id === 'card_actions'));
  assert.ok(closedCardA.raw.includes(encodeURIComponent(decAId)));

  // Verify coordinator mailbox received decision_resolution provenance and started a fresh turn.
  const mailboxAfterA = fx.runtime.store.mailbox.inputs(coordId, { origin: 'user' });
  const resItemA = mailboxAfterA.find(item => item.provenance.kind === 'decision_resolution' && item.provenance.decisionId === decAId);
  assert.ok(resItemA, 'Coordinator mailbox must receive decision_resolution for Task A');
  assert.equal(
    fx.codex.starts.filter(s => s.threadId === coordTaskInitial.threadId).length,
    coordStartsBeforeResolveA + 1,
  );

  // Now archiving Task A MUST succeed.
  const archiveARes = z.object({ businessTask: businessTaskSchema }).parse(await fx.action({
    action: 'set_business_task_lifecycle',
    requestId: 'archive-a-ok',
    businessTaskId: taskA.businessTaskId,
    expectedVersion: btABefore.version,
    lifecycle: { kind: 'historical', outcome: 'delivered', summary: 'Merged and archived' },
  }));
  assert.equal(archiveARes.businessTask.lifecycle.kind, 'historical');

  // --- Task B (supervised): request_decision v1 -> replaceExisting v2 -> stale v1 mobile click -> v2 mobile approve_with_edits ---
  const decBv1 = z.object({ decision: decisionInterruptSchema }).parse(await fx.action({
    action: 'request_decision',
    requestId: 'dec-b-plan-v1',
    businessTaskId: taskB.businessTaskId,
    kind: 'review',
    reviewStage: 'plan',
    title: 'Calibration batch plan v1',
    summary: 'Single-thread calibration queue.',
    brief: makeSbarBrief('technical_plan', 'Single-thread calibration queue.'),
    recommendation: 'Approve v1 plan.',
  })).decision;
  await fx.runtime.decisions.drain();

  const cardBv1 = fx.feishuHarness.createdCards.find(c => c.raw.includes('Calibration batch plan v1'));
  assert.ok(cardBv1);
  const tokenBv1Approve = fx.feishuHarness.decisionTokensForCard(cardBv1.cardId).find(b => b.name === 'btn_approve')?.token;
  assert.ok(tokenBv1Approve);

  // Coordinator updates proposal with replaceExisting: true -> v2 created, v1 superseded and v1 card closed.
  const decBv2Resp = z.object({
    decision: decisionInterruptSchema,
    supersededId: z.string().nullable(),
  }).parse(await fx.action({
    action: 'request_decision',
    requestId: 'dec-b-plan-v2',
    businessTaskId: taskB.businessTaskId,
    kind: 'review',
    reviewStage: 'plan',
    title: 'Calibration batch plan v2',
    summary: 'Bounded worker pool with rollback guard.',
    brief: makeSbarBrief('technical_plan', 'Bounded worker pool with rollback guard.'),
    recommendation: 'Approve v2 plan.',
    replaceExisting: true,
  }));
  await fx.runtime.decisions.drain();

  assert.equal(decBv2Resp.supersededId, decBv1.id);
  const reloadedBv1 = fx.runtime.store.decisions.getById(decBv1.id)!;
  assert.equal(reloadedBv1.status, 'superseded');
  assert.equal(reloadedBv1.supersededById, decBv2Resp.decision.id);
  const closedCardBv1 = fx.feishuHarness.updatedCards.find(
    u => u.cardId === cardBv1.cardId && u.raw.includes('已被新版方案取代，本卡作废'),
  );
  assert.ok(closedCardBv1, 'Task B v1 card must be closed via card.update on supersession');
  assert.equal(closedCardBv1.parsed.header?.template, 'grey');
  assert.ok(!closedCardBv1.parsed.body?.elements?.some(el => el.element_id === 'card_actions'));
  assert.ok(closedCardBv1.raw.includes(encodeURIComponent(decBv1.id)));

  // Mobile user clicks stale v1 button -> non-success toast without waking coordinator or altering v2.
  await fx.runtime.lanes.drain();
  fx.codex.complete(coordTaskInitial.threadId, 'Waiting for v2 decision.');
  await fx.runtime.tick();
  const coordStartsBeforeStaleB = fx.codex.starts.filter(s => s.threadId === coordTaskInitial.threadId).length;
  const mailboxCountBeforeStaleB = fx.runtime.store.mailbox.inputs(coordId, { origin: 'user' }).length;

  const staleV1Toast = await fx.feishuHarness.invokeCardAction({
    operator: { open_id: OWNER_ID },
    context: { open_chat_id: coordChatId, open_message_id: fx.feishuHarness.messageIdForCard(cardBv1.cardId) },
    action: { tag: 'button', value: { agent_loop_decision: tokenBv1Approve } },
  });
  assert.deepEqual(staleV1Toast, { toast: { type: 'info', content: '该待办已在其他端处理完毕' } });
  assert.equal(fx.runtime.store.mailbox.inputs(coordId, { origin: 'user' }).length, mailboxCountBeforeStaleB);
  assert.equal(fx.runtime.store.decisions.getById(decBv2Resp.decision.id)?.status, 'open');
  assert.equal(
    fx.codex.starts.filter(s => s.threadId === coordTaskInitial.threadId).length,
    coordStartsBeforeStaleB,
  );

  // Mobile user clicks v2 '带意见批准' button with form_value.decision_note -> resolves as approve_with_edits, closes v2 card, emits SSE & wakes coordinator.
  const cardBv2 = fx.feishuHarness.createdCards.find(c => c.raw.includes('Calibration batch plan v2'));
  assert.ok(cardBv2);
  const tokenBv2Edits = fx.feishuHarness.decisionTokensForCard(cardBv2.cardId).find(b => b.name === 'btn_approve_with_edits')?.token;
  assert.ok(tokenBv2Edits);

  const v2Toast = await fx.feishuHarness.invokeCardAction({
    operator: { open_id: OWNER_ID },
    context: { open_chat_id: coordChatId, open_message_id: fx.feishuHarness.messageIdForCard(cardBv2.cardId) },
    action: {
      tag: 'button',
      value: { agent_loop_decision: tokenBv2Edits },
      form_value: { decision_note: '先补单测再合并' },
    },
  });
  assert.deepEqual(v2Toast, { toast: { type: 'success', content: '决定已接收，正在唤醒协调者继续推进' } });
  await fx.runtime.decisions.drain();
  await fx.runtime.lanes.drain();

  const resolvedBv2 = fx.runtime.store.decisions.getById(decBv2Resp.decision.id)!;
  assert.equal(resolvedBv2.status, 'resolved');
  assert.equal(resolvedBv2.resolutionAction, 'approve_with_edits');
  assert.equal(resolvedBv2.resolutionNote, '先补单测再合并');
  assert.equal(resolvedBv2.resolvedChannel, 'feishu_card');

  const closedCardBv2 = fx.feishuHarness.updatedCards.find(
    u => u.cardId === cardBv2.cardId && u.raw.includes('已由飞书手机端带意见批准：先补单测再合并'),
  );
  assert.ok(closedCardBv2, 'Task B v2 card must be closed via card.update');
  assert.equal(closedCardBv2.parsed.header?.template, 'green');
  assert.ok(!closedCardBv2.parsed.body?.elements?.some(el => el.element_id === 'card_actions'));
  assert.ok(closedCardBv2.raw.includes(encodeURIComponent(decBv2Resp.decision.id)));
  assert.ok(
    fx.runtime.store.mailbox.inputs(coordId, { origin: 'user' }).some(
      item =>
        item.provenance.kind === 'decision_resolution'
        && item.provenance.decisionId === decBv2Resp.decision.id
        && item.provenance.action === 'approve_with_edits'
        && item.provenance.note === '先补单测再合并',
    ),
  );
  assert.equal(
    fx.codex.starts.filter(s => s.threadId === coordTaskInitial.threadId).length,
    coordStartsBeforeStaleB + 1,
  );

  const sseRaw = await readSseUntil(
    sseReader,
    text => text.includes(decAId) && text.includes(decBv2Resp.decision.id),
  );
  const sseControlEvents = parseSseEvents(sseRaw).filter(ev => ev.event === 'control');
  assert.ok(
    sseControlEvents.some(
      ev => (ev.data as { kind?: string; decisionId?: string }).kind === 'decision_updated'
        && (ev.data as { decisionId?: string }).decisionId === decBv2Resp.decision.id,
    ),
  );

  // --- Task C: native tool permission approval -> appears in /api/v1/inbox -> resolved locally -> closes remote Feishu approval card ---
  const turnIdC = fx.codex.snapshot(workerC.threadId).turnId!;
  const nativeReq: PendingRequest = {
    id: 'native-e2e-req-1',
    threadId: workerC.threadId,
    turnId: turnIdC,
    connectionEpoch: 'fake-epoch',
    kind: 'approval',
    prompt: 'Approve running hardware config check?',
    method: 'item/commandExecution/requestApproval',
    payload: { command: 'npm run check' },
    isBlocking: true,
  };
  fx.codex.snapshot(workerC.threadId).requests = [nativeReq];
  await fx.runtime.tick();

  const nativeCard = fx.feishuHarness.createdCards.find(c => c.raw.includes('Approve running hardware config check?'));
  assert.ok(nativeCard, 'Remote Feishu native approval card must be created');

  const inboxWithNative = await (await fetch(fx.dashboard.url + '/api/v1/inbox')).json();
  assert.equal(inboxWithNative.pendingNativeApprovals.length, 1);
  assert.equal(inboxWithNative.pendingNativeApprovals[0].requestId, nativeReq.id);

  const nativeResolveRes = await fetch(
    `${fx.dashboard.url}/api/v1/approvals/${encodeURIComponent(nativeReq.id)}/resolve`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-agentloop-token': csrfToken },
      body: JSON.stringify({
        taskId: workerC.id,
        requestId: nativeReq.id,
        epoch: nativeReq.connectionEpoch,
        threadId: workerC.threadId,
        turnId: turnIdC,
        decision: 'approve',
      }),
    },
  );
  assert.equal(nativeResolveRes.status, 200);

  await fx.runtime.tick();
  await fx.runtime.lanes.drain();

  assert.equal(fx.codex.approvals.length, 1);
  assert.equal(fx.codex.approvals[0]?.decision, 'approve');
  assert.ok(
    fx.feishuHarness.patchedElements.some(
      p => p.cardId === nativeCard.cardId && p.elementId === 'card_status' && p.content.includes('已批准'),
    ),
  );
  assert.ok(
    fx.feishuHarness.deletedElements.some(d => d.cardId === nativeCard.cardId && d.elementId === 'card_actions'),
  );
  const inboxAfterNative = await (await fetch(fx.dashboard.url + '/api/v1/inbox')).json();
  assert.equal(inboxAfterNative.pendingNativeApprovals.length, 0);
});

test('2. Trust dial override persists across store reopen, emits SSE trust_updated, and feishu.decisionCards hot-toggle disables new cards cleanly', async t => {
  const fx = await createE2EStack(t);
  const featureIssue = issue(201, {
    id: 'iss-feat-201',
    repository: 'example/repo',
    title: 'Hot toggle test feature',
    nativeType: 'Feature',
    labels: ['enhancement'],
  });
  fx.github.sources = [featureIssue];

  await fx.runtime.start();
  const coordId = fx.coordinatorId();
  const taskB = await fx.dispatch('disp-trust-201', { kind: 'issue', issueId: featureIssue.id }, 'Implement feature 201.');
  await fx.runtime.tick();

  const loopbackHtml = await (await fetch(fx.dashboard.url + '/')).text();
  const csrfToken = extractCsrfToken(loopbackHtml);
  const sseRes = await fetch(fx.dashboard.url + '/api/events', { signal: fx.abortSse.signal });
  assert.ok(sseRes.body);
  const sseReader = sseRes.body.getReader();

  // Flip trustLevel from supervised -> manual via PATCH /api/v1/business-tasks/:id/trust.
  const patchRes = await fetch(`${fx.dashboard.url}/api/v1/business-tasks/${encodeURIComponent(taskB.businessTaskId)}/trust`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', 'x-agentloop-token': csrfToken },
    body: JSON.stringify({ trustLevel: 'manual' }),
  });
  assert.equal(patchRes.status, 200);
  const patchBody = await patchRes.json();
  assert.equal(patchBody.businessTask.trustLevel, 'manual');
  assert.equal(patchBody.businessTask.trustSource, 'manual_override');

  // Verify SSE trust_updated and coordinator mailbox notification.
  const sseRaw = await readSseUntil(sseReader, text => text.includes('"trust_updated"'));
  const controlEvents = parseSseEvents(sseRaw).filter(ev => ev.event === 'control');
  assert.ok(
    controlEvents.some(
      ev => (ev.data as { kind?: string; businessTaskId?: string }).kind === 'trust_updated'
        && (ev.data as { businessTaskId?: string }).businessTaskId === taskB.businessTaskId,
    ),
  );
  assert.ok(
    fx.runtime.store.mailbox.inputs(coordId).some(
      item => item.provenance.kind === 'agent'
        && item.provenance.category === 'trust_updated'
        && item.message.text.includes('trustLevel: manual'),
    ),
  );

  // Hot-reload feishu.decisionCards.enabled = false and verify local-only decision works with zero Feishu cards sent.
  const nextConfig = configSchema.parse({
    ...fx.config,
    feishu: {
      ...fx.config.feishu,
      decisionCards: { enabled: false },
    },
  });
  applyReloadableConfig(fx.config, nextConfig);

  const cardsBeforeDisable = fx.feishuHarness.createdCards.length;
  const localOnlyDecision = z.object({ decision: decisionInterruptSchema }).parse(await fx.action({
    action: 'request_decision',
    requestId: 'dec-local-only',
    businessTaskId: taskB.businessTaskId,
    kind: 'question',
    title: 'Choose local-only option',
    summary: 'Feishu decision cards are turned off.',
    brief: makeSbarBrief('general', 'Feishu decision cards are turned off.'),
    recommendation: 'Use option A.',
    options: [{ id: 'opt-a', title: 'Option A' }, { id: 'opt-b', title: 'Option B' }],
  })).decision;
  await fx.runtime.decisions.drain();
  await fx.runtime.decisions.reconcileDeliveries();

  assert.equal(fx.feishuHarness.createdCards.length, cardsBeforeDisable);
  assert.equal(fx.runtime.store.decisions.listDeliveries(localOnlyDecision.id).length, 0);

  const inboxDuringDisable = await (await fetch(fx.dashboard.url + '/api/v1/inbox')).json();
  assert.equal(inboxDuringDisable.openDecisions.length, 1);
  assert.equal(inboxDuringDisable.openDecisions[0].id, localOnlyDecision.id);

  const resolveLocalOnly = await fetch(
    `${fx.dashboard.url}/api/v1/decisions/${encodeURIComponent(localOnlyDecision.id)}/resolve`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-agentloop-token': csrfToken },
      body: JSON.stringify({ expectedVersion: 1, action: 'answer', optionId: 'opt-a' }),
    },
  );
  assert.equal(resolveLocalOnly.status, 200);

  // Restart runtime & reopen ControlPlaneStore -> persisted trustLevel ('manual') survives across reopen.
  await fx.restart();
  const reopenedTask = fx.runtime.store.projects.getBusinessTask('proj-e2e', taskB.businessTaskId);
  assert.equal(reopenedTask.trustLevel, 'manual');
  assert.equal(reopenedTask.trustSource, 'manual_override');
});

test('3. Restart recovery finishes pending closing Feishu delivery idempotently, preserves open decisions, and enforces version fencing', async t => {
  const fx = await createE2EStack(t);
  const issue1 = issue(301, { id: 'iss-301', repository: 'example/repo', title: 'Task 301', nativeType: 'Feature', labels: ['enhancement'] });
  const issue2 = issue(302, { id: 'iss-302', repository: 'example/repo', title: 'Task 302', nativeType: 'Feature', labels: ['enhancement'] });
  fx.github.sources = [issue1, issue2];

  await fx.runtime.start();
  const t1 = await fx.dispatch('disp-301', { kind: 'issue', issueId: issue1.id }, 'Work 301.');
  const t2 = await fx.dispatch('disp-302', { kind: 'issue', issueId: issue2.id }, 'Work 302.');
  await fx.runtime.tick();

  // Create D1 (to be resolved with simulated Feishu close outage) and D2 (stays open across restart).
  const d1 = z.object({ decision: decisionInterruptSchema }).parse(await fx.action({
    action: 'request_decision',
    requestId: 'dec-rec-1',
    businessTaskId: t1.businessTaskId,
    kind: 'review',
    reviewStage: 'plan',
    title: 'Plan 301 (closing before crash)',
    summary: 'Will fail close before restart.',
    brief: makeSbarBrief('technical_plan', 'Will fail close before restart.'),
    recommendation: 'Approve.',
  })).decision;
  const d2 = z.object({ decision: decisionInterruptSchema }).parse(await fx.action({
    action: 'request_decision',
    requestId: 'dec-rec-2',
    businessTaskId: t2.businessTaskId,
    kind: 'review',
    reviewStage: 'merge',
    title: 'Merge 302 (survives restart)',
    summary: 'Remains open across crash.',
    brief: makeSbarBrief('merge_gate', 'Remains open across crash.'),
    recommendation: 'Merge.',
  })).decision;
  await fx.runtime.decisions.drain();

  const cardD1 = fx.feishuHarness.createdCards.find(c => c.raw.includes('Plan 301 (closing before crash)'));
  const cardD2 = fx.feishuHarness.createdCards.find(c => c.raw.includes('Merge 302 (survives restart)'));
  assert.ok(cardD1 && cardD2);

  // Inject transient FeishuRateLimitError(retryAfterMs=0) on CardKit card.update during D1 close so delivery stays in 'closing' state.
  fx.feishuHarness.failNextCardUpdateOnce(cardD1.cardId, new FeishuRateLimitError(429, 'rate limited during close', 0));
  const loopbackHtml = await (await fetch(fx.dashboard.url + '/')).text();
  const csrfToken1 = extractCsrfToken(loopbackHtml);

  const resolveD1Res = await fetch(`${fx.dashboard.url}/api/v1/decisions/${encodeURIComponent(d1.id)}/resolve`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-agentloop-token': csrfToken1 },
    body: JSON.stringify({ expectedVersion: 1, action: 'approve' }),
  });
  assert.equal(resolveD1Res.status, 200);
  await fx.runtime.decisions.drain();

  const preRestartDelivery1 = fx.runtime.store.decisions.listDeliveries(d1.id)[0]!;
  assert.equal(preRestartDelivery1.state, 'closing');
  assert.equal(preRestartDelivery1.consecutiveFailures, 1);

  // Simulate process stop + cold restart on same dataDir.
  await fx.restart();
  await fx.runtime.start();

  // Recovery MUST idempotently finish closing D1's Feishu card and keep D2 open at exact version 1.
  const postRestartDelivery1 = fx.runtime.store.decisions.listDeliveries(d1.id)[0]!;
  assert.equal(postRestartDelivery1.state, 'closed');
  const closedCardD1 = fx.feishuHarness.updatedCards.find(
    u => u.cardId === cardD1.cardId && u.raw.includes('已由本机决策收件箱批准'),
  );
  assert.ok(closedCardD1, 'D1 decision card must be closed idempotently via card.update after restart');
  assert.equal(closedCardD1.parsed.header?.template, 'green');
  assert.ok(!closedCardD1.parsed.body?.elements?.some(el => el.element_id === 'card_actions'));
  assert.ok(closedCardD1.raw.includes(encodeURIComponent(d1.id)));

  const reloadedD2 = fx.runtime.store.decisions.getById(d2.id)!;
  assert.equal(reloadedD2.status, 'open');
  assert.equal(reloadedD2.version, 1);

  // Stale expectedVersion against D2 is rejected by BOTH HTTP Command Channel (409) and Feishu card action (warning toast).
  const loopbackHtml2 = await (await fetch(fx.dashboard.url + '/')).text();
  const csrfToken2 = extractCsrfToken(loopbackHtml2);
  const staleHttpRes = await fetch(`${fx.dashboard.url}/api/v1/decisions/${encodeURIComponent(d2.id)}/resolve`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-agentloop-token': csrfToken2 },
    body: JSON.stringify({ expectedVersion: 99, action: 'approve' }),
  });
  assert.equal(staleHttpRes.status, 409);
  assert.equal((await staleHttpRes.json()).outcome, 'stale_version');

  // Also test stale Feishu card version by superseding D2 with v2, or bumping open D2 version while mobile holds v1 token.
  const d2CardToken = fx.feishuHarness.decisionTokensForCard(cardD2.cardId).find(b => b.name === 'btn_approve')?.token;
  assert.ok(d2CardToken);
  const coordChatId = fx.runtime.store.actors.task(fx.coordinatorId()).chatId!;
  fx.runtime.store.db.prepare('UPDATE decision_interrupts SET version = 2 WHERE id = ?').run(d2.id);
  const staleFeishuRes = await fx.feishuHarness.invokeCardAction({
    operator: { open_id: OWNER_ID },
    context: { open_chat_id: coordChatId, open_message_id: fx.feishuHarness.messageIdForCard(cardD2.cardId) },
    action: { tag: 'button', value: { agent_loop_decision: d2CardToken } },
  });
  assert.deepEqual(staleFeishuRes, { toast: { type: 'warning', content: '该待办已更新至新版，当前卡片已过期' } });
  assert.equal(fx.runtime.store.decisions.getById(d2.id)?.status, 'open');

  // Matching expectedVersion (2) resolves cleanly and closes cardD2.
  const resolveD2Ok = await fetch(`${fx.dashboard.url}/api/v1/decisions/${encodeURIComponent(d2.id)}/resolve`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-agentloop-token': csrfToken2 },
    body: JSON.stringify({ expectedVersion: 2, action: 'approve' }),
  });
  assert.equal(resolveD2Ok.status, 200);
  await fx.runtime.decisions.drain();
  assert.equal(fx.runtime.store.decisions.listDeliveries(d2.id)[0]?.state, 'closed');
});

test('4. Security boundary & role guardrails reject oversized coordinator group messages, worker decision calls, and LAN/non-CSRF writes with 403', async t => {
  const fx = await createE2EStack(t);
  const bugIssue = issue(401, { id: 'iss-401', repository: 'example/repo', title: 'Security check', nativeType: 'Bug', labels: ['bug'] });
  fx.github.sources = [bugIssue];

  await fx.runtime.start();
  const coordId = fx.coordinatorId();
  const task = await fx.dispatch('disp-sec-1', { kind: 'issue', issueId: bugIssue.id }, 'Check guardrails.');
  await fx.runtime.tick();

  // 1. Coordinator send_group_message > 1000 chars auto-archives to managed artifact & sends bounded summary; > hard limit still rejected.
  const oversizedGroupText = `Long group update\n${'y'.repeat(coordinatorGroupMessageMaxChars + 300)}`;
  const archivedGroupReceipt = z.object({
    outputId: z.string(),
    autoArchivedArtifactPath: z.string().min(1),
    autoTruncated: z.literal(true),
  }).parse(await fx.runtime.projectCall(coordId, {
    tool: 'send_group_message',
    arguments: { requestId: 'gm-over-limit', text: oversizedGroupText },
  }));
  const archivedOutput = fx.runtime.store.outbox.outputs(coordId).find(item => item.id === archivedGroupReceipt.outputId);
  assert.ok(archivedOutput);
  assert.ok(archivedOutput.text.length <= coordinatorGroupMessageMaxChars);
  assert.ok(archivedOutput.text.includes(archivedGroupReceipt.autoArchivedArtifactPath));
  assert.equal(await readFile(archivedGroupReceipt.autoArchivedArtifactPath, 'utf8'), oversizedGroupText);
  await assert.rejects(
    () => fx.runtime.projectCall(coordId, {
      tool: 'send_group_message',
      arguments: { requestId: 'gm-beyond-hard-limit', text: 'x'.repeat(32_769) },
    }),
    z.ZodError,
  );
  await fx.runtime.projectCall(coordId, {
    tool: 'send_group_message',
    arguments: { requestId: 'gm-exact-limit', text: 'x'.repeat(coordinatorGroupMessageMaxChars) },
  });

  // 2. Worker request_decision & cancel_decision rejected.
  await assert.rejects(
    () => fx.runtime.projects.call(task.taskId, {
      tool: 'project_action',
      arguments: {
        action: 'request_decision',
        requestId: 'w-dec-req',
        businessTaskId: task.businessTaskId,
        kind: 'review',
        title: 'Worker illegal decision',
        summary: 'Should fail.',
        recommendation: 'Fail.',
      } as unknown as ProjectAction,
    }),
    z.ZodError,
  );
  await assert.rejects(
    () => fx.runtime.projects.call(task.taskId, {
      tool: 'project_action',
      arguments: {
        action: 'cancel_decision',
        requestId: 'w-dec-cancel',
        decisionId: 'dec-any',
        reason: 'Should fail',
      } as unknown as ProjectAction,
    }),
    z.ZodError,
  );

  // Create real open decision so HTTP routes hit full validation & auth guard.
  const created = z.object({ decision: decisionInterruptSchema }).parse(await fx.action({
    action: 'request_decision',
    requestId: 'dec-sec-1',
    businessTaskId: task.businessTaskId,
    kind: 'question',
    title: 'Security test question',
    summary: 'Verify 403 isolation.',
    brief: makeSbarBrief('general', 'Verify 403 isolation.'),
    recommendation: 'Reject remote writes.',
  })).decision;
  await fx.runtime.decisions.drain();

  const loopbackHtml = await (await fetch(fx.dashboard.url + '/')).text();
  const csrfToken = extractCsrfToken(loopbackHtml);
  const port = new URL(fx.dashboard.url).port;

  // Non-loopback HTML and inbox never leak CSRF token and report writable=false.
  const nonLoopbackHtml = await sendRawHttp(fx.dashboard.url + '/', {
    method: 'GET',
    headers: { host: `0.0.0.0:${port}` },
  });
  assert.equal(nonLoopbackHtml.status, 200);
  assert.doesNotMatch(nonLoopbackHtml.body, /agent-loop-local-token/);

  const nonLoopbackInbox = await sendRawHttp(fx.dashboard.url + '/api/v1/inbox', {
    method: 'GET',
    headers: { host: `0.0.0.0:${port}` },
  });
  assert.equal(nonLoopbackInbox.status, 200);
  assert.deepEqual(JSON.parse(nonLoopbackInbox.body).access, { writable: false, channel: null });

  const worker = fx.runtime.store.actors.task(task.taskId);
  const writeRoutes = [
    {
      method: 'POST',
      path: `/api/v1/decisions/${encodeURIComponent(created.id)}/resolve`,
      body: JSON.stringify({ expectedVersion: 1, action: 'answer', note: 'Unauthorized' }),
    },
    {
      method: 'POST',
      path: '/api/v1/approvals/req-missing/resolve',
      body: JSON.stringify({
        taskId: worker.id,
        requestId: 'req-missing',
        epoch: 'fake-epoch',
        threadId: worker.threadId ?? 'thread-1',
        turnId: 'turn-1',
        decision: 'approve',
      }),
    },
    {
      method: 'PATCH',
      path: `/api/v1/business-tasks/${encodeURIComponent(task.businessTaskId)}/trust`,
      body: JSON.stringify({ trustLevel: 'manual' }),
    },
    {
      method: 'PUT',
      path: '/api/intake-rules',
      body: JSON.stringify({ projectId: 'proj-e2e', repositories: [] }),
    },
    {
      method: 'POST',
      path: '/api/intake-rules/preview',
      body: JSON.stringify({ projectId: 'proj-e2e', repositories: [] }),
    },
  ];

  const lanIp = Object.values(networkInterfaces())
    .flatMap(items => items ?? [])
    .find(item => item.family === 'IPv4' && !item.internal)?.address;

  for (const route of writeRoutes) {
    const nonLoopbackHost = await sendRawHttp(fx.dashboard.url + route.path, {
      method: route.method,
      headers: {
        host: `0.0.0.0:${port}`,
        'content-type': 'application/json',
        'x-agentloop-token': csrfToken,
      },
      body: route.body,
    });
    assert.equal(nonLoopbackHost.status, 403, `Expected 403 on non-loopback host for ${route.method} ${route.path}`);

    if (lanIp) {
      const lanRes = await fetch(`http://${lanIp}:${port}${route.path}`, {
        method: route.method,
        headers: { 'content-type': 'application/json', 'x-agentloop-token': csrfToken },
        body: route.body,
      });
      assert.equal(lanRes.status, 403, `Expected 403 on LAN IP for ${route.method} ${route.path}`);
    }

    const missingCsrf = await fetch(fx.dashboard.url + route.path, {
      method: route.method,
      headers: { 'content-type': 'application/json' },
      body: route.body,
    });
    assert.equal(missingCsrf.status, 403, `Expected 403 without CSRF token for ${route.method} ${route.path}`);

    const crossSite = await fetch(fx.dashboard.url + route.path, {
      method: route.method,
      headers: {
        'content-type': 'application/json',
        'x-agentloop-token': csrfToken,
        'sec-fetch-site': 'cross-site',
      },
      body: route.body,
    });
    assert.equal(crossSite.status, 403, `Expected 403 on cross-site request for ${route.method} ${route.path}`);
  }
});
