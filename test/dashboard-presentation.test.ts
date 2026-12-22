import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createContext, runInContext } from 'node:vm';
import { pathToFileURL } from 'node:url';
import { ControlPlaneStore } from '../src/storage/index.js';
import { ProjectDashboardReader } from '../src/dashboard/reader.js';
import { LiveExecution } from '../src/dashboard/live-execution.js';
import { startDashboard } from '../src/dashboard/server.js';
import { dashboardScript } from '../src/dashboard/page.js';
import { MAX_ARTIFACT_PREVIEW_BYTES, readManagedArtifact } from '../src/dashboard/artifacts.js';
import { extractStructuredBlocks, formatShortId } from '../src/dashboard/presentation.js';
import { ExecutionFixture } from './execution-fixture.js';
import { testExecution } from './test-config.js';
import { MockNodeList } from './helpers/dom-node-list.js';

class TestElement {
  private _children: TestElement[] = [];
  private _text = '';
  id = '';
  className = '';
  value = '';
  hidden = false;
  open = false;
  type = '';
  title = '';
  href = '';
  target = '';
  rel = '';
  scrollTop = 0;
  scrollHeight = 800;
  clientHeight = 240;
  style: Record<string, string> = {};
  dataset: Record<string, string> = {};
  attributes = new Map<string, string>();
  listeners = new Map<string, ((event?: unknown) => void)[]>();
  classList = {
    add: (name: string) => { const s = new Set(this.className.split(/\s+/).filter(Boolean)); s.add(name); this.className = [...s].join(' '); },
    remove: (name: string) => { const s = new Set(this.className.split(/\s+/).filter(Boolean)); s.delete(name); this.className = [...s].join(' '); },
    toggle: (name: string, force?: boolean) => {
      const s = new Set(this.className.split(/\s+/).filter(Boolean));
      const next = force !== undefined ? force : !s.has(name);
      if (next) s.add(name); else s.delete(name);
      this.className = [...s].join(' ');
    },
    contains: (name: string) => this.className.split(/\s+/).filter(Boolean).includes(name),
  };
  constructor(readonly tagName = '') {}
  private flatten(children: TestElement[]): TestElement[] {
    const result: TestElement[] = [];
    for (const child of children) {
      if (child.tagName === 'fragment') {
        result.push(...child._children);
        child._children = [];
      } else {
        result.push(child);
      }
    }
    return result;
  }
  get childNodes(): MockNodeList<TestElement> { return new MockNodeList(this._children); }
  get textContent(): string { return this._children.length ? this._children.map(c => c.textContent).join('') : this._text; }
  set textContent(v: string) { this._text = String(v ?? ''); this._children = []; }
  get innerText(): string { return this._children.length ? this._children.map(c => c.innerText).join('\n') : this._text; }
  append(...children: TestElement[]) { this._children.push(...this.flatten(children)); }
  replaceChildren(...children: TestElement[]) { this._text = ''; this._children = this.flatten(children); }
  setAttribute(name: string, value: string) { this.attributes.set(name, value); }
  removeAttribute(name: string) { this.attributes.delete(name); if (name === 'href') this.href = ''; }
  addEventListener(name: string, fn: (event?: unknown) => void) {
    const list = this.listeners.get(name) ?? [];
    list.push(fn);
    this.listeners.set(name, list);
  }
  click() {
    let stopped = false;
    const ev = { stopPropagation() { stopped = true; } };
    for (const fn of this.listeners.get('click') ?? []) fn(ev);
    return stopped;
  }
  dispatch(name: string, event?: unknown) { for (const fn of this.listeners.get(name) ?? []) fn(event); }
  scrollTo(opts: { top: number }) { this.scrollTop = opts.top; }
  descendants(): TestElement[] { return this._children.flatMap(child => [child, ...child.descendants()]); }
}

test('display read model front-loads issue identifiers, strips stale gate prefixes, extracts delivery summary, and inherits titles for generic manual prompts', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dashboard-presentation-rm-'));
  const store = new ControlPlaneStore(root);
  const feed = new ExecutionFixture();
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });

  store.projects.ensureProjectRow({ id: 'opentest', name: 'OpenTest', directory: root, repositories: [], instructions: '' });
  const coord = store.actors.createCoordinator({
    id: 'coord-ot', projectId: 'opentest', sourceId: 'coord:ot', prompt: 'Coordinate OpenTest', contextDirectory: root, skillPath: null, createdAt: 10,
  });

  // Case 1: #785 coordinator goal with stale "第一闸" text + single delivered worker with markdown receipt & artifact
  const worker785 = store.actors.createWorker({
    id: '61389ea7-499b-42ef-a440-3b3034068ed1',
    projectId: 'opentest',
    sourceId: 'w:785',
    prompt: '【专项修单 / 缺陷闭环修复】\n负责 GitHub Issue crysound/OpenTest#785（https://github.com/crysound/OpenTest/issues/785，《[B13][阶次分析] 电压通道单位菜单同时出现 V 与 Vrms/Vpeak 重复项（B130085、B130106）》）的端到端缺陷处理。\n\n【当前阶段与严格边界（第一闸：开工前只读调查）】\n严禁修改业务代码。',
    dispatchedAt: 20, dispatchRequestId: 'req-785', dispatchedByActorId: coord.id,
    contextDirectory: root, skillPath: null, execution: testExecution.worker, createdAt: 20,
  });
  store.actors.saveTask({ ...worker785, status: 'idle', executionStatus: 'completed', threadId: 'thr-785', updatedAt: 100 });
  const artifact785 = join(root, 'tasks', worker785.id, 'issue-785-gate2-delivery.md');
  store.actors.recordCompletion({
    taskId: worker785.id,
    callerId: coord.id,
    projectId: 'opentest',
    requestId: 'complete-785',
    outcome: 'delivered',
    summary: 'Issue #785 已完成 order-tools 3 处最小修复、隔离实机 B130085/B130106 全绿通过、零冲突变基复测直推 OpenTest-Plugins-Internal feature/v2.5.0（51bad8b）、发布脱敏回执（保打开、加 needs-qa）及工作树回收。',
    deliveryReferences: [
      'OpenTest-Plugins-Internal feature/v2.5.0 commit 51bad8b1c180896af091918458290c3c3a8f7b44',
      'https://github.com/crysound/OpenTest/issues/785#issuecomment-7649011534',
      artifact785,
    ],
    inboxSequence: 0,
    pendingInputIds: [],
    at: 95,
    operationId: 'op-785',
  });
  feed.publish(worker785.id, {
    threadId: 'thr-785', turnId: 'turn-785', itemId: 'final-785', kind: 'agent_message', label: '最终回答', createdAt: 96,
    text: [
      `已完成 Issue #785 收口。完整记录见 [issue-785-gate2-delivery.md](${pathToFileURL(artifact785).href})。`,
      '',
      '### 收口结果（measured）',
      '1. **变基与复测**：复跑阶次插件后端全套单元测试 212 项 0 失败、前端核心 182 用例全绿。',
      '2. **远端推送**：最终提交 `51bad8b1c180896af091918458290c3c3a8f7b44`（仅含 `Refs #785`）。',
      '3. **Issue 回执与标签**：已在 https://github.com/crysound/OpenTest/issues/785#issuecomment-7649011534 发布脱敏回执，保持 OPEN 并加 `needs-qa`。',
      '4. **现场清理**：临时工作树与隔离测试实例已彻底清理。',
    ].join('\n'),
  });

  const biz785 = store.projects.createBusinessTask('opentest', coord.id, {
    kind: 'coordinator-goal', coordinatorTaskId: coord.id, version: 7, key: 'issue-785-status', createdAt: 15,
    text: '业务任务：GitHub Issue crysound/OpenTest#785（[B13][阶次分析] 电压通道单位菜单同时出现 V 与 Vrms/Vpeak 重复项：B130085、B130106）\n- 来源消息：om_123\n- 特殊约束：严禁独自拉群（不调用 open_group）\n- 当前阶段：第一闸（开工前只读调查分析）',
  });
  store.projects.assignBusinessTask('opentest', biz785.id, worker785.id, coord.id);
  store.projects.setBusinessTaskLifecycle('opentest', biz785.id, 2, {
    kind: 'historical', outcome: 'delivered',
    summary: 'GitHub Issue crysound/OpenTest#785 修复已完成双闸确认与全量收口：后端 212 项 0 失败、前端核心 182 用例全绿，直推 OpenTest-Plugins-Internal feature/v2.5.0（51bad8b），B130085/B130106 实机全绿，已发布脱敏 Issue 回执、保持 OPEN 并添加 needs-qa 标签，临时工作树与测试实例已彻底清理。',
  }, coord.id);

  // Case 2: #765 generic manual prompt URL should adopt Worker's real issue subject & extract dual-repo commits
  const worker765 = store.actors.createWorker({
    id: '50d69508-00b1-4c71-abee-f797f4e0b5c4',
    projectId: 'opentest',
    sourceId: 'w:765',
    prompt: '【专项修单 / 缺陷闭环修复】\n负责 GitHub Issue crysound/OpenTest#765（https://github.com/crysound/OpenTest/issues/765，《中文界面下 FFT 数据选择器结果树部分节点仍显示英文》）的端到端缺陷处理。',
    dispatchedAt: 30, dispatchRequestId: 'req-765', dispatchedByActorId: coord.id,
    contextDirectory: root, skillPath: null, execution: testExecution.worker, createdAt: 30,
  });
  store.actors.saveTask({ ...worker765, status: 'idle', executionStatus: 'completed', threadId: 'thr-765', updatedAt: 110 });
  store.actors.recordCompletion({
    taskId: worker765.id, callerId: coord.id, projectId: 'opentest', requestId: 'complete-765', outcome: 'delivered',
    summary: '双仓直推完成（OpenTest 1fe3846c2、OpenTest-Plugins 1fe9bd6），并如实披露 B130109 高负载 UI 清理时序 BLOCKED。',
    deliveryReferences: [
      'OpenTest feature/v2.5.0 commit 1fe3846c2c268e4657a57a800fe613575d4d4df0',
      'OpenTest-Plugins feature/v2.5.0 commit 1fe9bd611e10d8f17c9b744bb232408cd6be1eda',
    ],
    inboxSequence: 0, pendingInputIds: [], at: 105, operationId: 'op-765',
  });
  const biz765 = store.projects.createBusinessTask('opentest', coord.id, {
    kind: 'manual', messageId: 'om_765', chatId: 'oc_1', senderId: 'u1', createdAt: 25,
    text: 'https://github.com/crysound/OpenTest/issues/765 帮我定位修复这个bug',
  });
  store.projects.assignBusinessTask('opentest', biz765.id, worker765.id, coord.id);
  store.projects.setBusinessTaskLifecycle('opentest', biz765.id, 2, {
    kind: 'historical', outcome: 'delivered',
    summary: '双仓直推 feature/v2.5.0 并回写 needs-qa。',
  }, coord.id);

  const reader = new ProjectDashboardReader(store, feed.execution, root);
  const overview = reader.overview();
  assert.deepEqual(feed.reads, []);

  const card785 = overview.businessTasks.find(b => b.id === biz785.id);
  assert.ok(card785?.display);
  assert.equal(card785.display.refKey, '#785');
  assert.equal(card785.display.moduleTag, 'B13 · 阶次分析');
  assert.deepEqual(card785.display.caseTags, ['B130085', 'B130106']);
  assert.equal(card785.display.displayTitle, '#785 电压通道单位菜单同时出现 V 与 Vrms/Vpeak 重复项');
  assert.doesNotMatch(card785.display.displayTitle, /第一闸|业务任务|严禁独自拉群/);
  assert.equal(card785.display.singleWorkerDeduped, true);
  assert.equal(card785.display.delivery.commits.length, 1);
  assert.equal(card785.display.delivery.commits[0]?.shortSha, '51bad8b');
  assert.equal(card785.display.delivery.testSummary.tone, 'ok');
  assert.match(card785.display.delivery.testSummary.headline, /后端 212\/212/);
  assert.match(card785.display.delivery.testSummary.headline, /前端 182\/182/);
  assert.equal(card785.display.delivery.issue?.commentId, 'issuecomment-7649011534');
  assert.deepEqual(card785.display.delivery.issue?.tags, ['needs-qa']);
  assert.equal(card785.display.delivery.cleanup.done, true);
  assert.equal(card785.display.artifacts[0]?.readable, true);
  assert.equal(card785.display.artifacts[0]?.name, 'issue-785-gate2-delivery.md');

  const w785 = card785.workers[0]?.display;
  assert.ok(w785);
  assert.doesNotMatch(w785.displayTitle, /专项修单|第一闸/);
  assert.equal(w785.blocks.length, 4);
  assert.equal(w785.blocks[0]?.title, '变基与复测');
  assert.equal(w785.blocks[0]?.tone, 'ok'); // "0 失败" must NOT trigger warn tone

  const card765 = overview.businessTasks.find(b => b.id === biz765.id);
  assert.ok(card765?.display);
  assert.equal(card765.display.displayTitle, '#765 中文界面下 FFT 数据选择器结果树部分节点仍显示英文');
  assert.equal(card765.display.delivery.commits.length, 2);
  assert.match(card765.display.delivery.caveat ?? '', /B130109.*BLOCKED/);
  assert.equal(card765.display.delivery.testSummary.tone, 'warn');

  assert.equal(formatShortId('worker-b'), 'worker-b');
  assert.match(formatShortId('business:96f25c713f1aa6186a2647454375f9348751fc7afd8fbd5594c0d27eec7e1b50'), /^biz:96f25c…1b50$/);
  assert.equal(extractStructuredBlocks('1. **推送（`main`）**：完成\n2. **清理**：完成', '默认').length, 2);
});

test('read-only artifact API serves redacted text inside tasks/attachments and blocks traversal or unsupported extensions', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dashboard-artifacts-api-'));
  const taskDir = join(root, 'tasks', 'w-1');
  await mkdir(taskDir, { recursive: true });
  const mdFile = join(taskDir, 'delivery.md');
  const binFile = join(taskDir, 'dump.sqlite');
  const largeFile = join(taskDir, 'huge.log');
  const outsideFile = join(root, 'outside.md');

  await writeFile(mdFile, '# Report\nToken: ghp_1234567890abcdefghij123456\nDone.', 'utf8');
  await writeFile(binFile, 'sqlite-binary', 'utf8');
  await writeFile(largeFile, 'A'.repeat(MAX_ARTIFACT_PREVIEW_BYTES + 2048), 'utf8');
  await writeFile(outsideFile, 'outside secret', 'utf8');

  const dashboard = await startDashboard({ dataDir: root, port: 0, host: '127.0.0.1' });
  t.after(async () => { await dashboard.close(); await rm(root, { recursive: true, force: true }); });

  const okRes = await fetch(dashboard.url + '/api/artifacts?path=' + encodeURIComponent('tasks/w-1/delivery.md'));
  assert.equal(okRes.status, 200);
  const okBody = await okRes.json();
  assert.equal(okBody.name, 'delivery.md');
  assert.equal(okBody.relativePath, 'tasks/w-1/delivery.md');
  assert.match(okBody.content, /\[REDACTED_GITHUB_TOKEN\]/);
  assert.doesNotMatch(okBody.content, /ghp_1234567890/);

  const fileUrlRes = await fetch(dashboard.url + '/api/artifacts?path=' + encodeURIComponent(pathToFileURL(mdFile).href));
  assert.equal(fileUrlRes.status, 200);

  const traversalRes = await fetch(dashboard.url + '/api/artifacts?path=' + encodeURIComponent('tasks/w-1/../../outside.md'));
  assert.equal(traversalRes.status, 403);

  const outsideRes = await fetch(dashboard.url + '/api/artifacts?path=' + encodeURIComponent(outsideFile));
  assert.equal(outsideRes.status, 403);

  const unsupportedRes = await fetch(dashboard.url + '/api/artifacts?path=' + encodeURIComponent('tasks/w-1/dump.sqlite'));
  assert.equal(unsupportedRes.status, 415);

  const missingRes = await fetch(dashboard.url + '/api/artifacts?path=' + encodeURIComponent('tasks/w-1/missing.md'));
  assert.equal(missingRes.status, 404);

  const largeRes = readManagedArtifact(root, 'tasks/w-1/huge.log');
  assert.equal(largeRes.ok, true);
  if (largeRes.ok) {
    assert.equal(largeRes.truncated, true);
    assert.match(largeRes.content, /已截断/);
  }
});

test('Scheme A UI renders inverted-pyramid overview, deduplicated badges, decoupled worker actions, sanitized markdown, artifact preview, and flicker-free streaming scroll anchor', async () => {
  const elements = new Map<string, TestElement>();
  const getEl = (id: string) => {
    let el = elements.get(id);
    if (!el) { el = new TestElement('div'); el.id = id; elements.set(id, el); }
    return el;
  };

  class FakeStream {
    static readonly OPEN = 1;
    static readonly CLOSED = 2;
    readyState = 0;
    onopen = () => {};
    onerror = () => {};
    listeners = new Map<string, (msg: { data: string }) => void>();
    constructor(readonly url: string) { streams.push(this); }
    close() { this.readyState = FakeStream.CLOSED; }
    open() { this.readyState = FakeStream.OPEN; this.onopen(); }
    addEventListener(name: string, fn: (msg: { data: string }) => void) { this.listeners.set(name, fn); }
    emit(name: string, val: unknown) { this.listeners.get(name)?.({ data: JSON.stringify(val) }); }
  }

  const streams: FakeStream[] = [];
  const fetches: string[] = [];
  const copied: string[] = [];

  const fullBizId = 'business:96f25c713f1aa6186a2647454375f9348751fc7afd8fbd5594c0d27eec7e1b50';
  const fullSha = '51bad8b1c180896af091918458290c3c3a8f7b44';
  const workerId = '61389ea7-499b-42ef-a440-3b3034068ed1';

  const workerCard = {
    id: workerId,
    projectId: 'proj-ot',
    role: 'worker',
    title: 'raw truncated prompt',
    status: 'idle',
    executionStatus: 'completed',
    formalCompletion: 'delivered',
    threadId: 'thr-785',
    updatedAt: 500,
    execution: { backend: 'agy', model: 'gemini-4-neon', reasoningEffort: 'high' },
    operational: { status: 'completed', subLabel: '已交付', rank: 1, guidance: null },
    display: {
      refKey: '#785',
      moduleTag: 'B13 · 阶次分析',
      caseTags: ['B130085'],
      shortTitle: '电压通道单位菜单重复',
      displayTitle: '#785 电压通道单位菜单重复',
      roleLabel: '缺陷修复与收口交付',
      shortId: '61389ea7…8ed1',
      oneLineSummary: '已完成修复与实机复测',
      listChips: [{ text: 'feature/v2.5.0@51bad8b', tone: 'ok', mono: true }],
      blocks: [
        {
          title: '远端推送与回执',
          tone: 'ok',
          markdown: `直推提交 \`${fullSha}\`，评论见 https://github.com/crysound/OpenTest/issues/785#issuecomment-7649011534，报告见 [issue-785-gate2-delivery.md](file:///data/tasks/${workerId}/issue-785-gate2-delivery.md)，外部路径 [ext.md](file:///outside/ext.md)，恶意链接 [xss](javascript:alert(1))。`,
        },
      ],
      fullReceiptMarkdown: '### 收口\n1. **推送**：完成',
      commits: [{ repo: 'OpenTest-Plugins-Internal', branch: 'feature/v2.5.0', sha: fullSha, shortSha: '51bad8b', note: null }],
      issueRef: { repo: 'crysound/OpenTest', number: 785, url: 'https://github.com/crysound/OpenTest/issues/785#issuecomment-7649011534', commentId: 'issuecomment-7649011534', label: '#785 · 回执评论', state: 'OPEN', tags: ['needs-qa'] },
      artifacts: [{ name: 'issue-785-gate2-delivery.md', rawPath: `tasks/${workerId}/issue-785-gate2-delivery.md`, relativePath: `tasks/${workerId}/issue-785-gate2-delivery.md`, readable: true }],
    },
  };

  const biz785 = {
    id: fullBizId,
    projectId: 'proj-ot',
    title: '业务任务：GitHub Issue crysound/OpenTest#785 截断旧标题',
    version: 3,
    source: { kind: 'coordinator-goal', coordinatorTaskId: 'coord-1', version: 7, key: 'issue-785', text: '原始第一闸任务提示词全文', createdAt: 10 },
    lifecycle: { kind: 'historical', outcome: 'delivered', summary: '已完成全量收口', at: 500, authorTaskId: 'coord-1' },
    owner: { taskId: 'coord-1', title: 'OpenTest 协调者' },
    project: { id: 'proj-ot', name: 'OpenTest', directory: '/workspace/opentest' },
    workers: [workerCard],
    rollup: { status: 'completed', subLabel: '已交付', rank: 1, counts: { attention: 0, failed: 0, running: 0, idle: 0, completed: 1 }, note: '已完成全量收口' },
    updatedAt: 500,
    display: {
      refKey: '#785',
      moduleTag: 'B13 · 阶次分析',
      caseTags: ['B130085', 'B130106'],
      shortTitle: '电压通道单位菜单重复',
      displayTitle: '#785 电压通道单位菜单重复',
      shortId: 'biz:96f25c…1b50',
      listSubtitle: '已完成全量收口',
      listChips: [
        { text: 'feature/v2.5.0@51bad8b', tone: 'ok', mono: true },
        { text: '后端 212 · 前端 182 ✓', tone: 'ok' },
        { text: 'needs-qa', tone: 'neutral' },
      ],
      delivery: {
        goalOneLiner: '已完成全量收口',
        commits: [{ repo: 'OpenTest-Plugins-Internal', branch: 'feature/v2.5.0', sha: fullSha, shortSha: '51bad8b', note: null }],
        codeStatusText: '已推送 1 笔提交',
        testSummary: { headline: '后端 212/212 · 前端 182/182 · 实机全绿', detail: null, shortTag: '后端 212 · 前端 182 ✓', tone: 'ok' },
        issue: { repo: 'crysound/OpenTest', number: 785, url: 'https://github.com/crysound/OpenTest/issues/785#issuecomment-7649011534', commentId: 'issuecomment-7649011534', label: '#785 · 回执评论', state: 'OPEN', tags: ['needs-qa'] },
        issueSummary: '已发布脱敏回执 · 保持 OPEN',
        cleanup: { done: true, label: '临时工作树与测试实例已彻底清理' },
        nextStep: '等待 QA 按 needs-qa 复测后关闭 Issue #785',
        caveat: null,
      },
      blocks: [],
      artifacts: workerCard.display.artifacts,
      sourceKindLabel: '协调者目标 · issue-785 v7',
      sourcePreview: '原始第一闸任务提示词全文',
      singleWorkerDeduped: true,
    },
  };

  const context = createContext({
    document: {
      getElementById: getEl,
      createElement: (tag: string) => new TestElement(tag),
      createDocumentFragment: () => new TestElement('fragment'),
      querySelectorAll: () => new MockNodeList<TestElement>(),
      addEventListener() {},
      activeElement: null,
    },
    navigator: {
      clipboard: { writeText: async (text: string) => { copied.push(text); } },
    },
    window: { addEventListener() {}, removeEventListener() {}, setInterval() {}, setTimeout() {}, clearTimeout() {}, innerWidth: 1440 },
    EventSource: FakeStream,
    fetch: async (url: string) => {
      fetches.push(url);
      if (url === '/api/snapshot') {
        return { ok: true, status: 200, json: async () => ({ tasks: [workerCard], projects: [{ id: 'proj-ot', name: 'OpenTest', directory: '/workspace/opentest', coordinatorTaskId: 'coord-1', members: [], tasks: [workerCard] }], businessTasks: [biz785], unassociatedWorkers: [], now: 600, runtime: null, dataDir: '/data' }) };
      }
      if (url.startsWith('/api/artifacts?')) {
        return { ok: true, status: 200, json: async () => ({ ok: true, name: 'issue-785-gate2-delivery.md', relativePath: `tasks/${workerId}/issue-785-gate2-delivery.md`, content: '### 交付正文\n- 已核验完成', truncated: false, sizeBytes: 42 }) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          task: { ...workerCard, status: 'running', executionStatus: 'running' },
          threadId: 'thr-785',
          cursor: 'ep:1',
          history: { kind: 'available' },
          timeline: [
            { id: 'ev-t1', seq: 1, taskId: workerId, threadId: 'thr-785', turnId: 'turn-1', type: 'TOOL_CALL', label: '命令 · completed', text: '$ mvn test', createdAt: 501 },
            { id: 'ev-n1', seq: 2, taskId: workerId, threadId: 'thr-785', turnId: 'turn-1', type: 'NARRATIVE', label: 'Agent', text: '正在整理 **变基', createdAt: 502 },
          ],
          inputs: [],
          outputs: [],
          diagnostics: [],
        }),
      };
    },
  });

  runInContext(dashboardScript, context);
  await new Promise<void>(resolve => setImmediate(resolve));

  // 1. Left list shows front-loaded refKey + clean shortTitle + Scheme A micro-pills
  getEl('toggle-archived').click();
  const bizRow = getEl('primary-pane').descendants().find(el => el.dataset.selectBusiness === fullBizId);
  assert.ok(bizRow);
  assert.match(bizRow.innerText, /#785/);
  assert.match(bizRow.innerText, /电压通道单位菜单重复/);
  assert.match(bizRow.innerText, /feature\/v2\.5\.0@51bad8b/);
  assert.doesNotMatch(bizRow.innerText, /业务任务：/);

  // 2. Open business drawer: inverted pyramid + short ID chip + deduplicated status badge
  bizRow.click();
  assert.equal(getEl('task-id').textContent, 'biz:96f25c…1b50');
  assert.equal(getEl('task-id').dataset.fullId, fullBizId);
  getEl('task-id').click();
  assert.equal(copied.at(-1), fullBizId);

  const overview = getEl('business-overview');
  const stack = overview.childNodes[0]!;
  assert.equal(stack.childNodes[0]!.classList.contains('delivery-section'), true);
  assert.equal(stack.childNodes[1]!.classList.contains('biz-worker-list'), true);
  assert.equal(stack.childNodes[2]!.classList.contains('overview-disclosure-group'), true);

  // Deduplication: single-worker overview contains 0 duplicate status-badge elements inside overview body
  assert.equal(overview.descendants().filter(el => el.classList.contains('status-badge')).length, 0);

  // Disclosures at bottom are collapsed by default
  const disclosures = overview.descendants().filter(el => el.tagName === 'details');
  assert.equal(disclosures.length, 2);
  assert.equal(disclosures[0]!.open, false);
  assert.equal(disclosures[1]!.open, false);
  assert.match(disclosures[0]!.innerText, /原始任务来源（完整保留）/);

  // 3. Decoupled Worker card (<article>): inner SHA copy, GitHub shortlink, artifact preview do NOT trigger live log navigation
  const workerArticle = overview.descendants().find(el => el.dataset.workerCard === workerId);
  assert.ok(workerArticle);
  assert.equal(workerArticle.tagName, 'article');

  // Verify sanitized markdown: no javascript: links, no raw file:/// hrefs
  const anchors = workerArticle.descendants().filter(el => el.tagName === 'a');
  assert.equal(anchors.every(a => /^https?:\/\//.test(a.href)), true);
  assert.equal(anchors.some(a => a.textContent.includes('#785 · 回执评论')), true);

  // Click SHA chip inside worker card -> copies 40-char SHA without opening worker detail
  const shaChip = workerArticle.descendants().find(el => el.dataset.copySha === fullSha);
  assert.ok(shaChip);
  shaChip.click();
  assert.equal(copied.at(-1), fullSha);
  assert.equal(fetches.filter(u => u.startsWith('/api/tasks/')).length, 0);

  // Click external non-managed file path chip -> copies local path without file:/// link
  const copyPathChip = workerArticle.descendants().find(el => el.dataset.copyPath?.includes('ext.md'));
  assert.ok(copyPathChip);
  copyPathChip.click();
  assert.match(copied.at(-1) ?? '', /ext\.md/);

  // Click managed artifact chip -> opens in-drawer read-only preview via /api/artifacts
  const artChip = workerArticle.descendants().find(el => el.dataset.artifactPath?.includes('issue-785-gate2-delivery.md'));
  assert.ok(artChip);
  artChip.click();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(getEl('artifact-sheet').hidden, false);
  assert.match(getEl('artifact-body').innerText, /交付正文/);
  assert.equal(fetches.filter(u => u.startsWith('/api/tasks/')).length, 0);

  // 4. Dedicated "实时日志 →" CTA navigates to worker live stream and preserves scroll anchor & node identity on streaming deltas
  const liveBtn = workerArticle.descendants().find(el => el.dataset.selectActor === workerId);
  assert.ok(liveBtn);
  liveBtn.click();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(getEl('artifact-sheet').hidden, true);
  assert.equal(fetches.filter(u => u === '/api/tasks/' + workerId).length, 1);

  const output = getEl('output');
  const toolGroupBefore = output.descendants().find(el => el.classList.contains('tool-group'));
  assert.ok(toolGroupBefore);
  // While streaming partial "**变基", raw "**" is stripped smoothly without flicker
  assert.doesNotMatch(output.innerText, /\*\*变基/);
  assert.match(output.innerText, /正在整理 变基/);

  // Scroll up to pause auto-follow and lock anchor
  output.scrollTop = 120;
  output.dispatch('scroll');
  assert.equal(getEl('jump-latest-btn').hidden, false);

  const liveStream = streams.at(-1)!;
  liveStream.open();
  liveStream.emit('execution', {
    taskId: workerId, threadId: 'thr-785', key: 'n1', turnId: 'turn-1',
    kind: 'agent_delta', label: 'Agent', text: '正在整理 **变基与复测**：已完成 `212/212`\n```bash\ngit push', createdAt: 503,
  });
  const toolGroupAfter = output.descendants().find(el => el.classList.contains('tool-group'));
  assert.equal(toolGroupAfter, toolGroupBefore); // Incremental patch kept existing sibling DOM node untouched
  assert.equal(output.scrollTop, 120); // Scroll anchor stayed locked
  assert.match(output.innerText, /变基与复测/);
});

test('display summaries ignore low-level tool, delta, and turn lifecycle events while preserving latestActivity and restart persistence', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dashboard-summary-filter-'));
  const store = new ControlPlaneStore(root);
  const feed = new ExecutionFixture();
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });

  store.projects.ensureProjectRow({ id: 'opentest', name: 'OpenTest', directory: root, repositories: [], instructions: '' });
  const coord = store.actors.createCoordinator({
    id: 'coord-1', projectId: 'opentest', sourceId: 'coord:1', prompt: 'Coordinate OpenTest', contextDirectory: root, skillPath: null, createdAt: 10,
  });
  store.actors.saveTask({ ...coord, status: 'running', executionStatus: 'running', threadId: 'thr-coord', threadBackend: 'agy', updatedAt: 100 });

  const workerBusy = store.actors.createWorker({
    id: 'worker-busy', projectId: 'opentest', sourceId: 'w:busy', prompt: 'Investigate #747 sweep timing',
    dispatchedAt: 20, dispatchRequestId: 'req-busy', dispatchedByActorId: coord.id,
    contextDirectory: root, skillPath: null, execution: testExecution.worker, createdAt: 20,
  });
  store.actors.saveTask({ ...workerBusy, status: 'idle', executionStatus: 'idle', threadId: 'thr-busy', threadBackend: 'agy', updatedAt: 100 });

  const workerFresh = store.actors.createWorker({
    id: 'worker-fresh', projectId: 'opentest', sourceId: 'w:fresh', prompt: 'Check #996 sample rate',
    dispatchedAt: 30, dispatchRequestId: 'req-fresh', dispatchedByActorId: coord.id,
    contextDirectory: root, skillPath: null, execution: testExecution.worker, createdAt: 30,
  });
  store.actors.saveTask({ ...workerFresh, status: 'running', executionStatus: 'running', threadId: 'thr-fresh', threadBackend: 'agy', updatedAt: 100 });

  const bizBusy = store.projects.createBusinessTask('opentest', coord.id, {
    kind: 'manual', messageId: 'om_747', chatId: 'oc_1', senderId: 'u1', createdAt: 19,
    text: '#747 扫频启动耗时实测',
  });
  store.projects.assignBusinessTask('opentest', bizBusy.id, workerBusy.id, coord.id);

  const emit = (taskId: string, event: Parameters<typeof feed.publish>[1]) => {
    store.actors.recordExecutionEvent(taskId, { backend: 'agy', node: 'local' }, event);
    feed.publish(taskId, event);
  };

  emit(coord.id, { threadId: 'thr-coord', turnId: 't1', itemId: 'm1', kind: 'agent_message', label: '最终回答', text: '已完成全局巡检并同步推进 4 路任务', createdAt: 101, isFinalAnswer: true });
  emit(coord.id, { threadId: 'thr-coord', turnId: 't2', itemId: null, kind: 'turn_start', label: '本轮开始', text: 'inProgress', createdAt: 102 });
  emit(coord.id, { threadId: 'thr-coord', turnId: 't2', itemId: 'tc1', kind: 'tool_start', label: '命令 · in_progress', text: '$ gh issue view 977 -R crysound/OpenTest', createdAt: 103 });
  emit(coord.id, { threadId: 'thr-coord', turnId: 't2', itemId: 'tc1', kind: 'tool_end', label: '命令 · completed', text: '$ gh issue view 977 -R crysound/OpenTest', createdAt: 104 });
  emit(coord.id, { threadId: 'thr-coord', turnId: 't2', itemId: 'tc2', kind: 'tool_end', label: 'read_file · completed', text: 'File /D:/workspace/notes.md', createdAt: 105 });
  emit(coord.id, { threadId: 'thr-coord', turnId: 't2', itemId: 'm2', kind: 'agent_delta', label: 'Agent', text: '正在核对', createdAt: 106 });
  emit(coord.id, { threadId: 'thr-coord', turnId: 't2', itemId: 'm-blank', kind: 'agent_message', label: 'Agent', text: ' \n\t ', createdAt: 107 });
  emit(coord.id, { threadId: 'thr-coord', turnId: 't2', itemId: null, kind: 'turn_end', label: '本轮结束', text: 'completed', createdAt: 108 });

  emit(workerBusy.id, { threadId: 'thr-busy', turnId: 't1', itemId: 'm1', kind: 'agent_message', label: 'Agent', text: '正在执行 0 ms 与 500 ms 扫频启动四段耗时实测。', createdAt: 110 });
  emit(workerBusy.id, { threadId: 'thr-busy', turnId: 't1', itemId: 'tc1', kind: 'tool_end', label: '命令 · completed', text: "$ ssh test-stress 'powershell -NoProfile -Command ...'", createdAt: 111 });

  emit(workerFresh.id, { threadId: 'thr-fresh', turnId: 't1', itemId: 'tc1', kind: 'tool_start', label: '命令 · in_progress', text: '$ Write-Host "=== inspect ==="', createdAt: 120 });

  const assertSummaries = (reader: ProjectDashboardReader, expectedBusyLatestText: string) => {
    const overview = reader.overview();
    const coordCard = overview.tasks.find(item => item.id === coord.id)!;
    assert.equal(coordCard.display?.oneLineSummary, '已完成全局巡检并同步推进 4 路任务');

    const busyCard = overview.tasks.find(item => item.id === workerBusy.id)!;
    assert.equal(busyCard.display?.oneLineSummary, '正在执行 0 ms 与 500 ms 扫频启动四段耗时实测。');
    assert.equal(busyCard.latestActivity?.text, expectedBusyLatestText);

    const busyBizCard = overview.businessTasks.find(item => item.id === bizBusy.id)!;
    assert.equal(busyBizCard.display?.listSubtitle, '正在执行 0 ms 与 500 ms 扫频启动四段耗时实测。');
    assert.equal(busyBizCard.display?.delivery.goalOneLiner, '正在执行 0 ms 与 500 ms 扫频启动四段耗时实测。');
    assert.equal(busyBizCard.workers[0]?.summary.text, expectedBusyLatestText);

    const freshCard = overview.tasks.find(item => item.id === workerFresh.id)!;
    assert.equal(freshCard.display?.oneLineSummary, '推进中');
    assert.doesNotMatch(freshCard.display?.oneLineSummary ?? '', /Write-Host|^\$/);
  };

  const liveReader = new ProjectDashboardReader(store, feed.execution, root);
  assertSummaries(liveReader, "$ ssh test-stress 'powershell -NoProfile -Command ...'");

  // Error event updates summary; subsequent agent_message supersedes it
  emit(coord.id, { threadId: 'thr-coord', turnId: 't3', itemId: 'e1', kind: 'error', label: '执行错误', text: '上游代理连接超时，正在重试', createdAt: 130 });
  assert.equal(liveReader.overview().tasks.find(item => item.id === coord.id)?.display?.oneLineSummary, '上游代理连接超时，正在重试');
  emit(coord.id, { threadId: 'thr-coord', turnId: 't3', itemId: 'm3', kind: 'agent_message', label: '最终回答', text: '已完成全局巡检并同步推进 4 路任务', createdAt: 131, isFinalAnswer: true });
  emit(coord.id, { threadId: 'thr-coord', turnId: 't3', itemId: 'tc3', kind: 'tool_end', label: '命令 · completed', text: '$ MCP Tool project_action', createdAt: 132 });
  emit(coord.id, { threadId: 'thr-coord', turnId: 't3', itemId: 'm-blank-2', kind: 'agent_message', label: 'Agent', text: '\r\n  ', createdAt: 133 });

  // After process restart, SQLite fallback still recovers the latest non-empty summary event
  feed.restart();
  assertSummaries(new ProjectDashboardReader(store, feed.execution, root), "$ ssh test-stress 'powershell -NoProfile -Command ...'");

  // Thread rotation does not leak the previous thread's summary event
  store.actors.saveTask({ ...store.actors.task(workerBusy.id), threadId: 'thr-busy-2' });
  const rotatedCard = new ProjectDashboardReader(store, feed.execution, root).overview().tasks.find(item => item.id === workerBusy.id)!;
  assert.equal(rotatedCard.display?.oneLineSummary, '运行等待');

  // High-volume tool events that evict the ring buffer still preserve the per-thread summary in LiveExecution
  const bounded = new LiveExecution(undefined, 3);
  bounded.publish('t-ring', { threadId: 'thr-ring', turnId: 't1', itemId: 'm1', kind: 'agent_message', label: 'Agent', text: '已启动第一批 5 条用例', createdAt: 1 });
  for (let i = 0; i < 10; i++) {
    bounded.publish('t-ring', { threadId: 'thr-ring', turnId: 't1', itemId: `tc-${i}`, kind: 'tool_end', label: '命令 · completed', text: `$ echo ${i}`, createdAt: i + 2 });
  }
  assert.equal(bounded.latestSummaryPublished('t-ring', 'thr-ring')?.text, '已启动第一批 5 条用例');
});
