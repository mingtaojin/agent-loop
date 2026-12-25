import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createContext, runInContext } from 'node:vm';
import { configSchema } from '../src/config.js';
import { ControlPlaneRuntime } from '../src/control/runtime.js';
import { InvalidExecutionProfileError } from '../src/execution.js';
import { dashboardCss, dashboardHtml, dashboardScript } from '../src/dashboard/page.js';
import { startDashboard } from '../src/dashboard/server.js';
import { CodexFake, FeishuFake, GitHubFake } from './fakes.js';
import { testExecution } from './test-config.js';

function extractCsrfToken(html: string): string {
  const match = /<meta\s+name="agent-loop-local-token"\s+content="([^"]+)"/i.exec(html);
  assert.ok(match?.[1], 'Expected agent-loop-local-token meta tag');
  return match[1];
}

test('dashboard workspace v3.2 defaults to system theme and preserves zero inline styles or HTML sinks', () => {
  assert.match(dashboardCss, /color-scheme:\s*light dark/);
  assert.match(dashboardCss, /@media\s*\(prefers-color-scheme:\s*dark\)/);
  assert.doesNotMatch(dashboardHtml, /\bstyle\s*=/i);
  assert.doesNotMatch(dashboardScript, /\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/);
  for (const id of [
    'rail',
    'theme-toggle-btn',
    'composer-input',
    'composer-send-btn',
    'composer-target',
    'right-inspector',
    'rinsp-tab-side',
    'side-toggle-btn',
    'cmd-palette-backdrop',
  ]) {
    assert.ok(dashboardHtml.includes(`id="${id}"`), `Expected DOM id="${id}"`);
  }
});

test('local message channel and ephemeral read-only side threads enforce auth, isolation, and zero SQLite pollution', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agent-side-thread-')));
  const projectDir = join(root, 'workspace');
  await mkdir(projectDir, { recursive: true });
  const config = configSchema.parse({
    dataDir: join(root, 'data'),
    dashboard: { host: '127.0.0.1', port: 8787 },
    execution: testExecution,
    feishu: { userOpenId: 'ou_owner' },
    projects: [{
      id: 'proj-alpha',
      name: 'Alpha Project',
      directory: projectDir,
      repositories: [{ name: 'example/repo' }],
    }],
  });

  const codex = new CodexFake();
  let capturedProjectHandler: ((req: unknown) => Promise<unknown>) | null = null;
  (codex as CodexFake & { setProjectHandler?: (handler: (req: unknown) => Promise<unknown>) => void }).setProjectHandler = handler => {
    capturedProjectHandler = handler;
  };
  const feishu = new FeishuFake();
  const runtime = new ControlPlaneRuntime(config, {
    github: new GitHubFake(),
    feishu,
    codex,
  });
  await runtime.projects.ensure();
  const coordinatorId = runtime.store.projects.routing('proj-alpha')?.coordinatorTaskId;
  assert.ok(coordinatorId, 'Expected coordinator task');

  const dashboard = await startDashboard({
    execution: runtime.execution,
    commands: runtime.commandPort(),
    dataDir: config.dataDir,
    host: '127.0.0.1',
    port: 0,
  });
  t.after(async () => {
    await dashboard.close();
    await runtime.close();
    await rm(root, { recursive: true, force: true });
  });

  const htmlRes = await fetch(dashboard.url + '/');
  assert.equal(htmlRes.status, 200);
  const token = extractCsrfToken(await htmlRes.text());

  // 1. Missing CSRF token rejected with 403
  const unauthMsg = await fetch(`${dashboard.url}/api/v1/actors/${encodeURIComponent(coordinatorId)}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'should be blocked' }),
  });
  assert.equal(unauthMsg.status, 403);

  const unauthSide = await fetch(`${dashboard.url}/api/v1/side-threads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ scopeKey: `actor:${coordinatorId}` }),
  });
  assert.equal(unauthSide.status, 403);

  // 2. Authorized actor message queues into persistent mailbox and deduplicates by idempotencyKey
  const beforeInputs = runtime.store.mailbox.inputs(coordinatorId).length;
  const msgRes = await fetch(`${dashboard.url}/api/v1/actors/${encodeURIComponent(coordinatorId)}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-agentloop-token': token },
    body: JSON.stringify({ text: '请同步今日进展', idempotencyKey: 'idem-msg-1' }),
  });
  assert.equal(msgRes.status, 202);
  const receipt = await msgRes.json() as { accepted: boolean; taskId: string };
  assert.equal(receipt.accepted, true);
  assert.equal(receipt.taskId, coordinatorId);
  assert.equal(runtime.store.mailbox.inputs(coordinatorId).length, beforeInputs + 1);

  const dupRes = await fetch(`${dashboard.url}/api/v1/actors/${encodeURIComponent(coordinatorId)}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-agentloop-token': token },
    body: JSON.stringify({ text: '请同步今日进展', idempotencyKey: 'idem-msg-1' }),
  });
  assert.equal(dupRes.status, 202);
  const dupReceipt = await dupRes.json() as { accepted: boolean };
  assert.equal(dupReceipt.accepted, false);
  assert.equal(runtime.store.mailbox.inputs(coordinatorId).length, beforeInputs + 1);

  // 3. Create ephemeral read-only side thread with initial message
  const scopeKey = `actor:${coordinatorId}`;
  const dataVersionBefore = runtime.store.dataVersion();
  const actorsBefore = runtime.store.actors.tasks().length;
  const feishuSentBefore = feishu.sent.length;
  const createdBefore = codex.created.length;

  const createRes = await fetch(`${dashboard.url}/api/v1/side-threads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-agentloop-token': token },
    body: JSON.stringify({
      scopeKey,
      taskId: coordinatorId,
      anchorLabel: '第 1 轮回复',
      contextSummary: '主线程正在排查 #747 阻抗查询耗时。',
      initialMessage: '解释一下为什么会有 23 次查询？',
    }),
  });
  assert.equal(createRes.status, 201);
  const createdPayload = await createRes.json() as { sideThread: { id: string; readOnly: boolean; status: string; messages: { role: string; text: string }[] } };
  const sideId = createdPayload.sideThread.id;
  assert.equal(createdPayload.sideThread.readOnly, true);
  assert.equal(createdPayload.sideThread.status, 'running');
  assert.equal(createdPayload.sideThread.messages.length, 1);

  // Underlying thread must be created readOnly + ephemeral
  assert.equal(codex.created.length, createdBefore + 1);
  const createdThreadInput = codex.created.at(-1)!;
  assert.equal(createdThreadInput.readOnly, true);
  assert.equal(createdThreadInput.ephemeral, true);
  assert.match(createdThreadInput.instructions, /READ-ONLY/);
  const sideExecThreadId = `thread-${codex.created.length}`;

  // Side thread must never be allowed to call project_action
  assert.ok(capturedProjectHandler, 'Expected runtime to register project handler');
  await assert.rejects(
    () => (capturedProjectHandler as (req: unknown) => Promise<unknown>)({
      threadId: sideExecThreadId,
      turnId: 'turn-1',
      connectionEpoch: 'ep-1',
      call: { tool: 'send_group_message', arguments: { text: 'leak' } },
    }),
    /requires an active task/i,
  );

  // Stream assistant response into side thread
  const now = Date.now();
  codex.onEvent?.({ threadId: sideExecThreadId, turnId: 'turn-1', itemId: 'item-1', kind: 'agent_delta', label: 'assistant', text: '因为循环遍历了 ', createdAt: now });
  codex.onEvent?.({ threadId: sideExecThreadId, turnId: 'turn-1', itemId: 'item-1', kind: 'agent_message', label: 'assistant', text: '因为循环遍历了 23 个通道。', createdAt: now + 10 });
  codex.onEvent?.({ threadId: sideExecThreadId, turnId: 'turn-1', itemId: null, kind: 'turn_end', label: 'turn', text: '', createdAt: now + 20 });

  const listRes = await fetch(`${dashboard.url}/api/v1/side-threads?scope=${encodeURIComponent(scopeKey)}`);
  assert.equal(listRes.status, 200);
  const listPayload = await listRes.json() as { sideThreads: { id: string; status: string; messages: { role: string; text: string; streaming?: boolean }[] }[] };
  assert.equal(listPayload.sideThreads.length, 1);
  assert.equal(listPayload.sideThreads[0]!.status, 'idle');
  assert.equal(listPayload.sideThreads[0]!.messages.length, 2);
  assert.equal(listPayload.sideThreads[0]!.messages[1]!.text, '因为循环遍历了 23 个通道。');
  assert.equal(listPayload.sideThreads[0]!.messages[1]!.streaming, false);

  // Zero SQLite / actor / Feishu / main-mailbox pollution
  assert.equal(runtime.store.dataVersion(), dataVersionBefore);
  assert.equal(runtime.store.actors.tasks().length, actorsBefore);
  assert.equal(feishu.sent.length, feishuSentBefore);
  assert.equal(runtime.store.mailbox.inputs(coordinatorId).length, beforeInputs + 1);

  // 4. Delete side thread
  const delRes = await fetch(`${dashboard.url}/api/v1/side-threads/${encodeURIComponent(sideId)}`, {
    method: 'DELETE',
    headers: { 'x-agentloop-token': token },
  });
  assert.equal(delRes.status, 200);
  assert.ok(codex.releasedThreads.includes(sideExecThreadId), 'Expected side thread to be released on delete');

  const afterList = await (await fetch(`${dashboard.url}/api/v1/side-threads?scope=${encodeURIComponent(scopeKey)}`)).json() as { sideThreads: unknown[] };
  assert.equal(afterList.sideThreads.length, 0);

  // 5. Recover endpoint enforces CSRF and clears empty uncertain thread locks
  const unauthRecover = await fetch(`${dashboard.url}/api/v1/actors/${encodeURIComponent(coordinatorId)}/recover`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ clearUncertainThread: true }),
  });
  assert.equal(unauthRecover.status, 403);

  runtime.store.actors.beginOperation(`${coordinatorId}:thread:99`, coordinatorId, 'thread:99');
  runtime.store.actors.uncertainOperation(`${coordinatorId}:thread:99`, 'simulated transient');
  const coordTask = runtime.store.actors.task(coordinatorId);
  coordTask.threadId = null;
  coordTask.status = 'failed';
  coordTask.reason = 'thread:99 操作结果不确定，需核对原资源后恢复，未重复创建';
  runtime.store.actors.saveTask(coordTask);

  const recRes = await fetch(`${dashboard.url}/api/v1/actors/${encodeURIComponent(coordinatorId)}/recover`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-agentloop-token': token },
    body: JSON.stringify({ clearUncertainThread: true }),
  });
  assert.equal(recRes.status, 200);
  const recPayload = await recRes.json() as { clearedOperations: number };
  assert.equal(recPayload.clearedOperations, 1);
  assert.equal(runtime.store.actors.operation(`${coordinatorId}:thread:99`), null);
});

test('InvalidExecutionProfileError during thread creation does not strand actor in uncertain lock', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agent-profile-err-')));
  const projectDir = join(root, 'workspace');
  await mkdir(projectDir, { recursive: true });
  const config = configSchema.parse({
    dataDir: join(root, 'data'),
    dashboard: { host: '127.0.0.1', port: 8787 },
    execution: testExecution,
    feishu: { userOpenId: 'ou_owner' },
    projects: [{ id: 'proj-alpha', name: 'Alpha', directory: projectDir, repositories: [{ name: 'example/repo' }] }],
  });
  const codex = new CodexFake();
  const origCreate = codex.createThread.bind(codex);
  let failOnce = true;
  codex.createThread = async input => {
    if (failOnce) {
      failOnce = false;
      throw new InvalidExecutionProfileError('agy session did not advertise a model config option', { cleanCreation: true });
    }
    return origCreate(input);
  };
  const runtime = new ControlPlaneRuntime(config, { github: new GitHubFake(), feishu: new FeishuFake(), codex });
  t.after(async () => {
    await runtime.close();
    await rm(root, { recursive: true, force: true });
  });
  await runtime.projects.ensure();
  const coordId = runtime.store.projects.routing('proj-alpha')!.coordinatorTaskId;
  await runtime.control(coordId, 'resume');
  assert.match(runtime.store.actors.task(coordId).reason ?? '', /model config option/);
  // Must NOT retain an uncertain thread operation
  assert.equal(runtime.store.actors.operation(`${coordId}:thread`), null);
  // Next retry succeeds without manual DB intervention
  await runtime.control(coordId, 'resume');
  assert.ok(runtime.store.actors.task(coordId).threadId, 'Expected coordinator thread to be created on retry');
});

test('system task inputs render as formatted collapsible strips while user inputs stay user bubbles', () => {
  class MiniEl {
    private _children: MiniEl[] = [];
    private _text = '';
    className = '';
    value = '';
    hidden = false;
    open = false;
    type = '';
    title = '';
    href = '';
    target = '';
    rel = '';
    style: Record<string, string> = {};
    dataset: Record<string, string> = {};
    classList = {
      add: (n: string) => { const s = new Set(this.className.split(/\s+/).filter(Boolean)); s.add(n); this.className = [...s].join(' '); },
      remove: (n: string) => { const s = new Set(this.className.split(/\s+/).filter(Boolean)); s.delete(n); this.className = [...s].join(' '); },
      toggle: (n: string, f?: boolean) => { const s = new Set(this.className.split(/\s+/).filter(Boolean)); if (f ?? !s.has(n)) s.add(n); else s.delete(n); this.className = [...s].join(' '); },
      contains: (n: string) => this.className.split(/\s+/).filter(Boolean).includes(n),
    };
    constructor(readonly tagName = '') {}
    private flatten(items: MiniEl[]): MiniEl[] {
      return items.flatMap(c => (c.tagName === 'fragment' ? c._children.splice(0) : [c]));
    }
    get childNodes() { return this._children; }
    get textContent(): string { return this._children.length ? this._children.map(c => c.textContent).join('') : this._text; }
    set textContent(v: string) { this._text = String(v ?? ''); this._children = []; }
    append(...items: MiniEl[]) { this._children.push(...this.flatten(items)); }
    replaceChildren(...items: MiniEl[]) { this._text = ''; this._children = this.flatten(items); }
    addEventListener() {}
    setAttribute() {}
    removeAttribute() {}
    descendants(): MiniEl[] { return this._children.flatMap(c => [c, ...c.descendants()]); }
  }
  const elements = new Map<string, MiniEl>();
  const getEl = (id: string) => { let e = elements.get(id); if (!e) { e = new MiniEl(); elements.set(id, e); } return e; };
  class NoopEventSource { close() {} addEventListener() {} }
  const context = createContext({
    document: {
      getElementById: getEl,
      createElement: (tag = '') => new MiniEl(tag),
      createDocumentFragment: () => new MiniEl('fragment'),
      querySelector: () => null,
      querySelectorAll: () => [],
      documentElement: new MiniEl('html'),
    },
    EventSource: NoopEventSource,
    window: { addEventListener() {}, setInterval() {}, setTimeout() {} },
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ tasks: [], projects: [], now: 0 }) }),
    URL,
    Date,
    console,
  });
  runInContext(dashboardScript, context);
  runInContext(`
    snapshot = {
      tasks: [{
        id: 'd63b18c4-1663-4296-ada5-e4c1f60729d2',
        role: 'worker',
        display: { refKey: '#579', shortTitle: '开启不保存原始波形' },
      }],
      businessTasks: [{
        id: 'biz-579',
        display: { refKey: '#579', shortTitle: '开启不保存原始波形' },
        workers: [{ id: 'd63b18c4-1663-4296-ada5-e4c1f60729d2' }],
      }],
      projects: [],
    };
  `, context);

  const workerPayload = 'Worker d63b18c4-1663-4296-ada5-e4c1f60729d2 execution_status. A turn ending is not proof of completion.\nTool execution failed or was interrupted before turn completed';
  const parsedWorker = runInContext(`parseSystemInputMessage(${JSON.stringify(workerPayload)})`, context) as { badge: string; tone: string; title: string; jumpActorId: string | null };
  assert.equal(parsedWorker.badge, '状态回报');
  assert.equal(parsedWorker.tone, 'warn');
  assert.match(parsedWorker.title, /#579/);
  assert.match(parsedWorker.title, /工具执行失败或回合被中断/);
  assert.equal(parsedWorker.jumpActorId, 'd63b18c4-1663-4296-ada5-e4c1f60729d2');

  const fullIssue = 'GitHub Issue facts as data. Check existing work before dispatch. Resolved trustLevel: auto (autoMergeReview: false).\n' + JSON.stringify({
    repository: 'crysound/OpenTest',
    number: 996,
    url: 'https://github.com/crysound/OpenTest/issues/996',
    title: '[Bug] 扫频测量',
    state: 'OPEN',
    assignees: ['alice'],
    labels: ['bug'],
    body: '### 问题描述\n\n第一行\n第二行',
  });
  const parsedFull = runInContext(`parseSystemInputMessage(${JSON.stringify(fullIssue)})`, context) as { badge: string; tone: string; title: string; markdown: string; rawPretty: string; meta: string[] };
  assert.equal(parsedFull.badge, 'GitHub 工单');
  assert.equal(parsedFull.tone, 'info');
  assert.equal(parsedFull.title, '#996 [Bug] 扫频测量');
  assert.equal(parsedFull.markdown, '### 问题描述\n\n第一行\n第二行');
  assert.ok(parsedFull.meta.includes('@alice'));
  assert.ok(parsedFull.rawPretty.includes('"number": 996'));

  const truncatedIssue = 'GitHub Issue facts as data. Check existing work before dispatch.\n{"repository":"crysound/OpenTest","number":996,"title":"[Bug] 截断测试","body":"### 业务模块\\n\\n扫频测量截断处\n…';
  const parsedTrunc = runInContext(`parseSystemInputMessage(${JSON.stringify(truncatedIssue)})`, context) as { title: string; markdown: string };
  assert.equal(parsedTrunc.title, '#996 [Bug] 截断测试');
  assert.match(parsedTrunc.markdown, /### 业务模块\n\n扫频测量截断处/);
  assert.match(parsedTrunc.markdown, /已截断/);

  const commentPayload = 'GitHub comment as data. Assess impact.\n' + JSON.stringify({
    repository: 'crysound/OpenTest',
    url: 'https://github.com/crysound/OpenTest/issues/579#issuecomment-123',
    author: 'bob',
    body: '请补充复现步骤',
  });
  const parsedComment = runInContext(`parseSystemInputMessage(${JSON.stringify(commentPayload)})`, context) as { badge: string; title: string };
  assert.equal(parsedComment.badge, 'GitHub 评论');
  assert.match(parsedComment.title, /^#579 bob：请补充复现步骤$/);

  const decisionPayload = 'Decision resolved (review:plan).\ntitle: 方案 A\naction: approve\nnote: 第一行\n第二行备注';
  const parsedDec = runInContext(`parseSystemInputMessage(${JSON.stringify(decisionPayload)})`, context) as { badge: string; tone: string; title: string; kv: [string, string][] };
  assert.equal(parsedDec.badge, '决策回执');
  assert.equal(parsedDec.tone, 'ok');
  assert.match(parsedDec.title, /方案 A · 按推荐批准/);
  assert.deepEqual(structuredClone(parsedDec.kv), [['标题', '方案 A'], ['结论', '按推荐批准'], ['说明', '第一行\n第二行备注']]);

  const userRec = runInContext(`(() => { const ev = { id: 'u1', type: 'INPUT', label: '用户输入', text: '继续推进整体进度', createdAt: 1000 }; const r = buildEntryNode(ev); patchEntryNode(r, ev, false, new Map()); return r; })()`, context) as { el: MiniEl };
  assert.ok(userRec.el.classList.contains('is-user'));
  assert.ok(!userRec.el.classList.contains('is-system'));
  assert.ok(userRec.el.textContent.includes('继续推进整体进度'));

  // Feishu group verbatim bubble patches status in place; coordinator 最终回答 is labeled 内部总结
  const groupTransition = runInContext(`(() => {
    detail = { task: { id: 'c1', role: 'coordinator' }, inputs: [], outputs: [] };
    const ev1 = { id: 'group-out:g1', type: 'OUTPUT', label: '飞书群发送中', text: '群原文', createdAt: 1100 };
    const rec = buildEntryNode(ev1);
    patchEntryNode(rec, ev1, false, new Map());
    const beforeTag = rec.tagEl.textContent;
    const beforePending = rec.el.classList.contains('is-pending');
    const ev2 = { id: 'group-out:g1', type: 'OUTPUT', label: '已发飞书群', text: '群原文', createdAt: 1100 };
    patchEntryNode(rec, ev2, false, new Map());
    const coordFinal = buildEntryNode({ id: 'event:f1', type: 'OUTPUT', label: '最终回答', text: '内部总结正文', createdAt: 1200 });
    detail = { task: { id: 'w1', role: 'worker' }, inputs: [], outputs: [] };
    const workerFinal = buildEntryNode({ id: 'event:f2', type: 'OUTPUT', label: '最终回答', text: 'Worker 回答', createdAt: 1300 });
    return {
      beforeTag,
      beforePending,
      afterTag: rec.tagEl.textContent,
      afterPending: rec.el.classList.contains('is-pending'),
      isGroupBubble: rec.el.classList.contains('is-feishu-group'),
      coordFinalTag: coordFinal.tagEl.textContent,
      workerFinalTag: workerFinal.tagEl.textContent,
    };
  })()`, context) as {
    beforeTag: string;
    beforePending: boolean;
    afterTag: string;
    afterPending: boolean;
    isGroupBubble: boolean;
    coordFinalTag: string;
    workerFinalTag: string;
  };
  assert.equal(groupTransition.isGroupBubble, true);
  assert.equal(groupTransition.beforeTag, '⏳ 飞书群发送中');
  assert.equal(groupTransition.beforePending, true);
  assert.equal(groupTransition.afterTag, '↗ 已发飞书群');
  assert.equal(groupTransition.afterPending, false);
  assert.equal(groupTransition.coordFinalTag, '✓ 内部总结');
  assert.equal(groupTransition.workerFinalTag, '✓ 最终回答');

  const sysRec = runInContext(`(() => { const ev = { id: 's1', type: 'INPUT', label: '任务输入', text: ${JSON.stringify(fullIssue)}, createdAt: 1000 }; const r = buildEntryNode(ev); patchEntryNode(r, ev, false, new Map()); return r; })()`, context) as { el: MiniEl };
  assert.ok(sysRec.el.classList.contains('is-system'));
  assert.ok(!sysRec.el.classList.contains('is-user'));
  const desc = sysRec.el.descendants();
  assert.ok(desc.some(d => d.tagName === 'details' && d.classList.contains('sys-event')));
  assert.ok(desc.some(d => d.tagName === 'summary' && d.textContent.includes('查看原始 JSON')));

  // History panel: non-user origin uses formatted strip without duplicate inline clock; user origin stays plain
  runInContext(`
    detail = {
      inputs: [
        { id: 'h-user', origin: 'user', text: '手动指令', createdAt: 1000 },
        { id: 'h-sys', origin: 'event', text: ${JSON.stringify(workerPayload)}, createdAt: 2000 },
      ],
      outputs: [
        { id: 'mirror:abcdef0123456789', kind: 'system_notice', status: 'sent', text: '【来自本机看板】**原样**', createdAt: 1001 },
        { id: 'plain-out-1', kind: 'explicit_group', status: 'sent', text: '普通回复', createdAt: 2001 },
      ],
    };
    renderHistory();
  `, context);
  const historyDesc = getEl('history').descendants();
  assert.ok(historyDesc.some(d => d.classList.contains('msg-body') && d.textContent === '手动指令'));
  const histSysDetails = historyDesc.find(d => d.tagName === 'details' && d.classList.contains('sys-event'));
  assert.ok(histSysDetails, 'Expected formatted sys-event in history for non-user input');
  assert.ok(!histSysDetails!.descendants().some(d => d.classList.contains('sys-event-time')));
  assert.ok(histSysDetails!.textContent.includes('工具执行失败或回合被中断'));
  const mirrorArticle = historyDesc.find(d => d.tagName === 'article' && d.textContent.includes('飞书同步 (sent)'));
  assert.ok(mirrorArticle, 'Expected mirror output labeled as 飞书同步');
  assert.ok(!mirrorArticle!.classList.contains('out'), 'Mirror output should not be styled as assistant reply');
  assert.ok(mirrorArticle!.descendants().some(d => d.classList.contains('msg-body') && d.textContent === '【来自本机看板】**原样**'));
});

test('sendActorMessage mirrors non-Feishu inputs to bound Feishu group as plain text, redacts secrets, stays idempotent, and never blocks delivery', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agent-web-mirror-')));
  const projectDir = join(root, 'workspace');
  await mkdir(projectDir, { recursive: true });
  const config = configSchema.parse({
    dataDir: join(root, 'data'),
    dashboard: { host: '127.0.0.1', port: 8787 },
    execution: testExecution,
    feishu: { userOpenId: 'ou_owner' },
    projects: [{ id: 'proj-m', name: 'Mirror Project', directory: projectDir, repositories: [] }],
  });
  const feishu = new FeishuFake();
  const codex = new CodexFake();
  const runtime = new ControlPlaneRuntime(config, { github: new GitHubFake(), feishu, codex });
  t.after(async () => {
    await runtime.close();
    await rm(root, { recursive: true, force: true });
  });
  await runtime.projects.ensure();
  const coordId = runtime.store.actors.coordinatorIdForProject('proj-m')!;
  const coord = runtime.store.actors.task(coordId);
  runtime.store.actors.saveTask({ ...coord, chatId: 'oc_coord', status: 'idle', executionStatus: 'idle' });

  const queuedEvents: string[] = [];
  runtime.execution.subscribeControlEvents(ev => {
    if (ev.kind === 'message_queued' && ev.taskId) queuedEvents.push(ev.taskId);
  });

  // Track ordering: mirror must reach Feishu before coordinator turn starts
  const order: string[] = [];
  const origSend = feishu.send.bind(feishu);
  feishu.send = async input => {
    order.push(`feishu:${input.text}`);
    return origSend(input);
  };
  const origStartTurn = codex.startTurn.bind(codex);
  codex.startTurn = async input => {
    order.push('turn_start');
    return origStartTurn(input);
  };

  // Single-line message with duplicate idempotencyKey + secret token redaction
  const secretToken = 'ghp_1234567890abcdef1234567890abcdef';
  const r1 = await runtime.commandPort().sendActorMessage!({
    taskId: coordId,
    text: `  汇报进度 ${secretToken}  `,
    channel: 'local_web',
    actorIdentity: 'local:owner',
    idempotencyKey: 'mirror-dup-1',
  });
  const r2 = await runtime.commandPort().sendActorMessage!({
    taskId: coordId,
    text: `汇报进度 ${secretToken}`,
    channel: 'local_web',
    actorIdentity: 'local:owner',
    idempotencyKey: 'mirror-dup-1',
  });
  assert.equal(r1.accepted, true);
  assert.equal(r2.accepted, false);
  assert.equal(queuedEvents.filter(id => id === coordId).length, 1, 'must emit message_queued only once');
  await runtime.lanes.drain();

  assert.equal(feishu.sent.length, 1);
  assert.equal(feishu.sent[0]!.chatId, 'oc_coord');
  assert.equal(feishu.sent[0]!.renderMode, 'plain');
  assert.equal(feishu.sent[0]!.text, '【来自本机看板】汇报进度 [REDACTED_GITHUB_TOKEN]');
  assert.equal(order[0], 'feishu:【来自本机看板】汇报进度 [REDACTED_GITHUB_TOKEN]');
  assert.equal(order[1], 'turn_start');
  assert.ok(runtime.store.mailbox.input(coordId, r1.inputId)?.status === 'delivered');

  // Multiline message starts on new line after prefix
  feishu.send = origSend;
  await runtime.commandPort().sendActorMessage!({
    taskId: coordId,
    text: '第一行\n第二行',
    channel: 'local_web',
    actorIdentity: 'local:owner',
  });
  await runtime.lanes.drain();
  assert.equal(feishu.sent.at(-1)!.text, '【来自本机看板】\n第一行\n第二行');

  // Feishu-originated channel skips mirror to prevent loops
  const sentBeforeFeishuChannel = feishu.sent.length;
  await runtime.commandPort().sendActorMessage!({
    taskId: coordId,
    text: '跳过镜像',
    channel: 'feishu',
    actorIdentity: 'feishu:ou_owner',
  });
  await runtime.lanes.drain();
  assert.equal(feishu.sent.length, sentBeforeFeishuChannel);

  // Feishu send failure marks mirror uncertain without blocking delivery to the actor
  feishu.loseSendAck = true;
  const rFail = await runtime.commandPort().sendActorMessage!({
    taskId: coordId,
    text: '飞书抖动也要投递',
    channel: 'local_web',
    actorIdentity: 'local:owner',
  });
  await runtime.lanes.drain();
  assert.equal(runtime.store.mailbox.input(coordId, rFail.inputId)?.status, 'delivered');
  const failedMirror = runtime.store.outbox.outputs(coordId).find(item => item.text === '【来自本机看板】飞书抖动也要投递');
  assert.equal(failedMirror?.status, 'uncertain');

  // Groupless worker does not mirror or open a group
  const worker = runtime.store.actors.createWorker({
    id: 'worker-no-group',
    projectId: 'proj-m',
    sourceId: 'w:nogroup',
    prompt: 'Work quietly',
    dispatchedAt: Date.now(),
    dispatchRequestId: 'd:nogroup',
    dispatchedByActorId: coordId,
    contextDirectory: projectDir,
    skillPath: null,
    execution: testExecution.worker,
    createdAt: Date.now(),
  });
  const sentBeforeWorker = feishu.sent.length;
  await runtime.commandPort().sendActorMessage!({
    taskId: worker.id,
    text: '只给无群 Worker',
    channel: 'local_web',
    actorIdentity: 'local:owner',
  });
  await runtime.lanes.drain();
  assert.equal(feishu.sent.length, sentBeforeWorker);
  assert.equal(runtime.store.actors.task(worker.id).chatId, null);
});

test('side-thread UI recovers from send errors, off-scope updates, SSE reconnects, and running-state fallback polling without thrashing DOM', async () => {
  class MiniEl {
    private _children: MiniEl[] = [];
    private _text = '';
    id = '';
    className = '';
    value = '';
    rows = 1;
    placeholder = '';
    disabled = false;
    hidden = false;
    open = false;
    type = '';
    title = '';
    selected = false;
    scrollHeight = 0;
    scrollTop = 0;
    style: Record<string, string> = {};
    dataset: Record<string, string> = {};
    classList = {
      add: (n: string) => { const s = new Set(this.className.split(/\s+/).filter(Boolean)); s.add(n); this.className = [...s].join(' '); },
      remove: (n: string) => { const s = new Set(this.className.split(/\s+/).filter(Boolean)); s.delete(n); this.className = [...s].join(' '); },
      toggle: (n: string, f?: boolean) => { const s = new Set(this.className.split(/\s+/).filter(Boolean)); if (f ?? !s.has(n)) s.add(n); else s.delete(n); this.className = [...s].join(' '); },
      contains: (n: string) => this.className.split(/\s+/).filter(Boolean).includes(n),
    };
    constructor(readonly tagName = '') {}
    private flatten(items: MiniEl[]): MiniEl[] {
      return items.flatMap(c => (c.tagName === 'fragment' ? c._children.splice(0) : [c]));
    }
    get childNodes() { return this._children; }
    get textContent(): string { return this._children.length ? this._children.map(c => c.textContent).join('') : this._text; }
    set textContent(v: string) { this._text = String(v ?? ''); this._children = []; }
    append(...items: MiniEl[]) { this._children.push(...this.flatten(items)); }
    replaceChildren(...items: MiniEl[]) { this._text = ''; this._children = this.flatten(items); }
    addEventListener() {}
    setAttribute() {}
    removeAttribute() {}
    descendants(): MiniEl[] { return this._children.flatMap(c => [c, ...c.descendants()]); }
  }

  const elements = new Map<string, MiniEl>();
  const getEl = (id: string) => { let e = elements.get(id); if (!e) { e = new MiniEl(); e.id = id; elements.set(id, e); } return e; };

  const esListeners = new Map<string, Array<(ev?: unknown) => void>>();
  class FakeEventSource {
    static OPEN = 1;
    readyState = 1;
    close() {}
    addEventListener(type: string, cb: (ev?: unknown) => void) {
      const list = esListeners.get(type) ?? [];
      list.push(cb);
      esListeners.set(type, list);
    }
  }

  let serverSideState: Array<{
    id: string;
    scopeKey: string;
    anchorLabel: string;
    status: string;
    error: string | null;
    messages: Array<{ id: string; role: string; text: string; createdAt: number }>;
  }> = [
    {
      id: 'side:1',
      scopeKey: 'biz:b1',
      anchorLabel: '当前线程快照 · /btw',
      status: 'running',
      error: null,
      messages: [{ id: 'm1', role: 'user', text: '提问', createdAt: 1 }],
    },
  ];
  let fetchSideCount = 0;

  const testSnapshot = {
    tasks: [],
    projects: [{ id: 'p1', name: 'P1' }],
    businessTasks: [
      { id: 'b1', projectId: 'p1', lifecycle: { kind: 'active' }, display: { refKey: '#1791', shortTitle: 'A' }, rollup: { status: 'idle', label: '空闲' }, workers: [] },
      { id: 'b2', projectId: 'p1', lifecycle: { kind: 'active' }, display: { refKey: '#1792', shortTitle: 'B' }, rollup: { status: 'idle', label: '空闲' }, workers: [] },
    ],
    openDecisions: [],
    recentDecisions: [],
    unassociatedWorkers: [],
    pendingNativeApprovals: [],
    now: Date.now(),
  };

  const context = createContext({
    document: {
      getElementById: getEl,
      createElement: (tag = '') => new MiniEl(tag),
      createDocumentFragment: () => new MiniEl('fragment'),
      querySelector: (sel: string) => sel.includes('agent-loop-local-token') ? { getAttribute: () => 'tok-local' } : null,
      querySelectorAll: () => [],
      addEventListener() {},
      hidden: false,
      documentElement: new MiniEl('html'),
    },
    EventSource: FakeEventSource,
    window: { addEventListener() {}, setInterval() {}, setTimeout: (fn: () => void) => { fn(); return 1; }, clearTimeout() {} },
    fetch: async (url: string, init?: { method?: string }) => {
      if (url.startsWith('/api/v1/side-threads?scope=')) {
        fetchSideCount++;
        const scope = decodeURIComponent(url.slice('/api/v1/side-threads?scope='.length));
        const filtered = serverSideState.filter(item => item.scopeKey === scope);
        return { ok: true, status: 200, json: async () => ({ sideThreads: filtered }) };
      }
      if (url.endsWith('/messages') && init?.method === 'POST') {
        serverSideState = [{
          ...serverSideState[0]!,
          status: 'error',
          error: 'agy session/new timed out after 120000ms',
        }];
        return { ok: false, status: 400, json: async () => ({ error: 'agy session/new timed out after 120000ms' }) };
      }
      return { ok: true, status: 200, headers: { get: () => null }, json: async () => testSnapshot };
    },
    URL,
    Date,
    console,
  });

  runInContext(dashboardScript, context);
  await new Promise(r => setImmediate(r));
  runInContext(`
    snapshot = ${JSON.stringify(testSnapshot)};
    selectedEntity = { kind: 'business', id: 'b1' };
    setRightInspector('side', true);
  `, context);

  // Wait for initial loadSideThreads
  await new Promise(r => setImmediate(r));
  assert.match(getEl('side-messages').textContent, /旁支正在只读响应/);
  const initialTextarea = getEl('side-composer-wrap').descendants().find(n => n.tagName === 'textarea');
  assert.ok(initialTextarea?.disabled, 'textarea should be disabled while running');

  // 1. Running-state fallback poll with unchanged payload must NOT rebuild textarea DOM
  runInContext('lastSidePollAt = 0; maybePollRunningSideThreads(false);', context);
  await new Promise(r => setImmediate(r));
  const afterUnchangedTextarea = getEl('side-composer-wrap').descendants().find(n => n.tagName === 'textarea');
  assert.strictEqual(afterUnchangedTextarea, initialTextarea, 'unchanged poll should preserve textarea node');

  // 2. Off-scope SSE side_thread_updated invalidates cached scope; switching back reloads fresh state
  runInContext(`selectedEntity = { kind: 'business', id: 'b2' };`, context);
  serverSideState = [{
    ...serverSideState[0]!,
    status: 'error',
    error: 'agy session/new timed out after 120000ms',
  }];
  runInContext(`scheduleSideThreadRefresh('biz:b1');`, context);
  assert.equal(runInContext(`sideThreadsLoadedScopes.has('biz:b1')`, context), false);

  const countBeforeSwitchBack = fetchSideCount;
  runInContext(`
    selectedEntity = { kind: 'business', id: 'b1' };
    syncSideThreadPaneForTarget(resolveDrawerTarget());
  `, context);
  await new Promise(r => setImmediate(r));
  assert.ok(fetchSideCount > countBeforeSwitchBack, 'switching back to invalidated scope must reload side threads');
  assert.match(getEl('side-messages').textContent, /错误：agy session\/new timed out after 120000ms/);
  const recoveredTextarea = getEl('side-composer-wrap').descendants().find(n => n.tagName === 'textarea');
  assert.equal(recoveredTextarea?.disabled, false, 'textarea should re-enable once error state is synced');

  // 3. sendSideMessage HTTP error triggers immediate state resync from server
  serverSideState = [{
    ...serverSideState[0]!,
    status: 'running',
    error: null,
  }];
  runInContext(`
    sideThreadsByScope.set('biz:b1', [{
      id: 'side:1',
      scopeKey: 'biz:b1',
      anchorLabel: '当前线程快照 · /btw',
      status: 'running',
      error: null,
      messages: [{ id: 'm1', role: 'user', text: '提问', createdAt: 1 }],
    }]);
    sideScopeFingerprint.set('biz:b1', sideThreadsFingerprint(sideThreadsByScope.get('biz:b1')));
    renderSideThreadPane(false);
  `, context);
  assert.match(getEl('side-messages').textContent, /旁支正在只读响应/);
  await runInContext(`sendSideMessage('side:1', '再试一次')`, context);
  await new Promise(r => setImmediate(r));
  assert.match(getEl('side-messages').textContent, /错误：agy session\/new timed out after 120000ms/);

  // 4. SSE reconnect ('open' fired second time) clears loaded cache and refreshes active side scope
  const openHandlers = esListeners.get('open') ?? [];
  assert.ok(openHandlers.length >= 1, 'control stream should attach open listener');
  const countBeforeReconnect = fetchSideCount;
  openHandlers.forEach(fn => fn()); // initial open
  openHandlers.forEach(fn => fn()); // reconnect open
  await new Promise(r => setImmediate(r));
  assert.ok(fetchSideCount > countBeforeReconnect, 'SSE reconnect should refresh active side-thread scope');
});
