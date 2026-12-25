import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createContext, runInContext } from 'node:vm';
import { classifyArtifactReference } from '../src/dashboard/artifacts.js';
import type { DisplayArtifactRef } from '../src/dashboard/presentation.js';
import { ControlPlaneStore } from '../src/storage/index.js';
import { ProjectDashboardReader } from '../src/dashboard/reader.js';
import { startDashboard } from '../src/dashboard/server.js';
import { dashboardCss, dashboardScript } from '../src/dashboard/page.js';
import { ExecutionFixture } from './execution-fixture.js';
import { testExecution } from './test-config.js';
import { MockNodeList } from './helpers/dom-node-list.js';

const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);

class MockElement {
  private _children: MockElement[] = [];
  private _text = '';
  id = '';
  className = '';
  value = '';
  hidden = false;
  disabled = false;
  open = false;
  type = '';
  title = '';
  href = '';
  src = '';
  alt = '';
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
    add: (name: string) => {
      const s = new Set(this.className.split(/\s+/).filter(Boolean));
      s.add(name);
      this.className = [...s].join(' ');
    },
    remove: (name: string) => {
      const s = new Set(this.className.split(/\s+/).filter(Boolean));
      s.delete(name);
      this.className = [...s].join(' ');
    },
    toggle: (name: string, force?: boolean) => {
      const s = new Set(this.className.split(/\s+/).filter(Boolean));
      const next = force !== undefined ? force : !s.has(name);
      if (next) s.add(name);
      else s.delete(name);
      this.className = [...s].join(' ');
    },
    contains: (name: string) => this.className.split(/\s+/).filter(Boolean).includes(name),
  };
  constructor(readonly tagName = 'div') {}
  private flatten(children: MockElement[]): MockElement[] {
    const out: MockElement[] = [];
    for (const child of children) {
      if (child.tagName === 'fragment') {
        out.push(...child._children);
        child._children = [];
      } else {
        out.push(child);
      }
    }
    return out;
  }
  get childNodes(): MockNodeList<MockElement> { return new MockNodeList(this._children); }
  get textContent(): string { return this._children.length ? this._children.map(c => c.textContent).join('') : this._text; }
  set textContent(v: string) { this._text = String(v ?? ''); this._children = []; }
  get innerText(): string { return this._children.length ? this._children.map(c => c.innerText).join('\n') : this._text; }
  append(...children: MockElement[]) { this._children.push(...this.flatten(children)); }
  replaceChildren(...children: MockElement[]) { this._text = ''; this._children = this.flatten(children); }
  setAttribute(name: string, value: string) { this.attributes.set(name, value); }
  getAttribute(name: string): string | null { return this.attributes.get(name) ?? null; }
  removeAttribute(name: string) { this.attributes.delete(name); if (name === 'href') this.href = ''; }
  addEventListener(name: string, fn: (event?: unknown) => void) {
    const list = this.listeners.get(name) ?? [];
    list.push(fn);
    this.listeners.set(name, list);
  }
  click() {
    for (const fn of this.listeners.get('click') ?? []) fn({ stopPropagation() {} });
  }
  descendants(): MockElement[] { return this._children.flatMap(child => [child, ...child.descendants()]); }
}

test('classifyArtifactReference marks managed image extensions as readable and blocks outside images', () => {
  const dataDir = join('D:', 'agent-loop-data');
  const pngAbs = join(dataDir, 'tasks', 'w-1782', 'screenshots', '01-shot.png');
  const webpRel = 'attachments/img-1/photo.webp';
  const outsidePng = join('D:', 'outside', 'leak.png');
  const sqliteAbs = join(dataDir, 'tasks', 'w-1782', 'db.sqlite');

  const pngRes = classifyArtifactReference(dataDir, pngAbs);
  assert.equal(pngRes.readable, true);
  assert.equal(pngRes.relativePath, 'tasks/w-1782/screenshots/01-shot.png');

  const webpRes = classifyArtifactReference(dataDir, webpRel);
  assert.equal(webpRes.readable, true);
  assert.equal(webpRes.relativePath, 'attachments/img-1/photo.webp');

  const outsideRes = classifyArtifactReference(dataDir, outsidePng);
  assert.equal(outsideRes.readable, false);
  assert.equal(outsideRes.relativePath, null);

  const sqliteRes = classifyArtifactReference(dataDir, sqliteAbs);
  assert.equal(sqliteRes.readable, false);
  assert.equal(sqliteRes.relativePath, null);
});

test('presentation extracts all 6 screenshots across workers with readable=true and /api/artifacts reports accurate 404 for missing images', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dashboard-img-preview-'));
  const store = new ControlPlaneStore(root);
  const feed = new ExecutionFixture();
  let storeClosed = false;
  const closeStoreOnce = () => {
    if (!storeClosed) {
      storeClosed = true;
      store.close();
    }
  };
  t.after(async () => {
    closeStoreOnce();
    await rm(root, { recursive: true, force: true });
  });

  const workerAId = 'w-1782-prev';
  const workerBId = 'w-1782-curr';
  const dirA = join(root, 'tasks', workerAId, 'screenshots');
  const dirB = join(root, 'tasks', workerBId, 'screenshots');
  await mkdir(dirA, { recursive: true });
  await mkdir(dirB, { recursive: true });

  const shotNames = [
    '01-s310003-empty-type-tree-hidden.png',
    '02-s310003-with-sweep-dsv-entry-and-dialog.png',
    '03a-history-immutable-old-record-no-dsv.png',
    '03b-history-rerun-new-record-with-dsv.png',
    '04-s310010-limit-v-vs-display-dbv-fail.png',
    '05-s310011-independent-card-unit-no-sync.png',
  ];
  await writeFile(join(dirA, shotNames[0]!), TINY_PNG);
  for (const name of shotNames) {
    await writeFile(join(dirB, name), TINY_PNG);
  }
  const reportPath = join(root, 'tasks', workerBId, 'repro-visual-evidence-1782.md');
  await writeFile(reportPath, `# 1782 Evidence\n- \`${join(dirB, shotNames[0]!)}\`\n`, 'utf8');

  store.projects.ensureProjectRow({ id: 'opentest', name: 'OpenTest', directory: root, repositories: [], instructions: '' });
  const coord = store.actors.createCoordinator({
    id: 'coord-1', projectId: 'opentest', sourceId: 'coord:1', prompt: 'Coordinate', contextDirectory: root, skillPath: null, createdAt: 10,
  });
  const wA = store.actors.createWorker({
    id: workerAId, projectId: 'opentest', sourceId: 'w:a', prompt: 'Repro #1782 pass 1',
    dispatchedAt: 20, dispatchRequestId: 'r-a', dispatchedByActorId: coord.id,
    contextDirectory: root, skillPath: null, execution: testExecution.worker, createdAt: 20,
  });
  const wB = store.actors.createWorker({
    id: workerBId, projectId: 'opentest', sourceId: 'w:b', prompt: 'Repro #1782 pass 2',
    dispatchedAt: 30, dispatchRequestId: 'r-b', dispatchedByActorId: coord.id,
    contextDirectory: root, skillPath: null, execution: testExecution.worker, createdAt: 30,
  });
  store.actors.recordCompletion({
    taskId: wA.id, callerId: coord.id, projectId: 'opentest', requestId: 'c-a', outcome: 'delivered',
    summary: 'Pass 1 done', deliveryReferences: [join(dirA, shotNames[0]!), join(root, 'tasks', workerAId, 'verify.mjs')],
    inboxSequence: 0, pendingInputIds: [], at: 25, operationId: 'op-a',
  });
  store.actors.recordCompletion({
    taskId: wB.id, callerId: coord.id, projectId: 'opentest', requestId: 'c-b', outcome: 'delivered',
    summary: 'Pass 2 done', deliveryReferences: [reportPath, ...shotNames.map(n => join(dirB, n))],
    inboxSequence: 0, pendingInputIds: [], at: 40, operationId: 'op-b',
  });
  const biz = store.projects.createBusinessTask('opentest', coord.id, {
    kind: 'manual', messageId: 'm-1782', chatId: 'oc_1', senderId: 'owner', createdAt: 15, text: '#1782 repro',
  });
  store.projects.assignBusinessTask('opentest', biz.id, wA.id, coord.id);
  store.projects.assignBusinessTask('opentest', biz.id, wB.id, coord.id);

  const reader = new ProjectDashboardReader(store, feed.execution, root);
  const overview = reader.overview();
  const bizCard = overview.businessTasks.find(b => b.id === biz.id);
  assert.ok(bizCard?.display);
  const workerBCard = bizCard.workers.find(w => w.id === workerBId);
  const workerBDisplay = workerBCard?.display;
  assert.ok(workerBDisplay);

  // Every screenshot on workerB must be readable=true with normalized relativePath
  for (const name of shotNames) {
    const art: DisplayArtifactRef | undefined = workerBDisplay.artifacts.find((a: DisplayArtifactRef) => a.name === name);
    assert.ok(art, `expected workerB artifact ${name}`);
    assert.equal(art.readable, true, `${name} should be readable`);
    assert.equal(art.relativePath, `tasks/${workerBId}/screenshots/${name}`);
  }
  // Business-level merged artifacts should not truncate 04/05 screenshots
  assert.ok(bizCard.display.artifacts.some(a => a.relativePath === `tasks/${workerBId}/screenshots/${shotNames[5]}`));
  closeStoreOnce();

  // HTTP /api/artifacts and /api/artifacts/raw
  const dashboard = await startDashboard({ dataDir: root, port: 0, host: '127.0.0.1' });
  try {
    const absRes = await fetch(dashboard.url + '/api/artifacts?path=' + encodeURIComponent(join(dirB, shotNames[0]!)));
    assert.equal(absRes.status, 200);
    const absMeta = await absRes.json() as { kind: string; relativePath: string; mimeType: string };
    assert.equal(absMeta.kind, 'image');
    assert.equal(absMeta.relativePath, `tasks/${workerBId}/screenshots/${shotNames[0]}`);
    assert.equal(absMeta.mimeType, 'image/png');

    const rawRes = await fetch(dashboard.url + '/api/artifacts/raw?path=' + encodeURIComponent(absMeta.relativePath));
    assert.equal(rawRes.status, 200);
    assert.equal(rawRes.headers.get('content-type'), 'image/png');

    // Missing PNG should return 404 (not misleading 415 unsupported type)
    const missingImgRes = await fetch(dashboard.url + '/api/artifacts?path=' + encodeURIComponent(`tasks/${workerBId}/screenshots/missing.png`));
    assert.equal(missingImgRes.status, 404);
  } finally {
    await dashboard.close();
  }
});

test('Focus artifact sheet CSS positions as overlay inside .focus-detail-col', () => {
  assert.match(dashboardCss, /\.focus-detail-col\s*>\s*\.artifact-sheet[\s\S]*?position:\s*absolute[\s\S]*?inset:\s*0/);
});

test('Focus image preview survives background snapshot refreshes (runningCount change & queue updates) and Markdown inline image paths open preview', async () => {
  const elements = new Map<string, MockElement>();
  const getEl = (id: string) => {
    let el = elements.get(id);
    if (!el) { el = new MockElement('div'); el.id = id; elements.set(id, el); }
    return el;
  };
  const findById = (id: string): MockElement | null => {
    if (elements.has(id)) return elements.get(id)!;
    for (const rootEl of elements.values()) {
      const hit = rootEl.descendants().find(d => d.id === id);
      if (hit) return hit;
    }
    return null;
  };

  getEl('mode-focus-btn');
  getEl('mode-panorama-btn');
  getEl('focus-inbox-pane').hidden = true;
  getEl('inspector-drawer').hidden = true;
  getEl('right-inspector').className = 'right-inspector closed';
  getEl('rinsp-panel-file');
  getEl('rinsp-file-empty');
  getEl('artifact-sheet').hidden = true;
  getEl('artifact-title');
  getEl('artifact-path');
  getEl('artifact-body');
  getEl('business-overview');
  getEl('decision-view');
  getEl('drawer-tabs');
  getEl('primary-pane');
  getEl('intake-modal-backdrop').hidden = true;
  getEl('runtime-popover').hidden = true;

  const dataDir = 'D:\\soft\\ideaworkspace2\\opentest-github\\agent-loop\\data';
  const shotRel = 'tasks/5db95f26-8cf2-4176-a6ed-4603a7df711c/screenshots/01-s310003-empty-type-tree-hidden.png';
  const shotAbs = `${dataDir}\\tasks\\5db95f26-8cf2-4176-a6ed-4603a7df711c\\screenshots\\01-s310003-empty-type-tree-hidden.png`;
  const mdRel = 'tasks/5db95f26-8cf2-4176-a6ed-4603a7df711c/repro-visual-evidence-1782.md';
  const mdAbs = `${dataDir}\\tasks\\5db95f26-8cf2-4176-a6ed-4603a7df711c\\repro-visual-evidence-1782.md`;

  let runningWorkerStatus: 'running' | 'idle' = 'running';
  let decisionUpdatedAt = 1000;
  const fetchedUrls: string[] = [];

  const makeSnapshot = () => {
    const decision = {
      id: 'decision:1782',
      businessTaskId: 'biz:1782',
      projectId: 'opentest',
      status: 'open',
      kind: 'review',
      stage: 'plan',
      title: '#1782 空分析态是否展示 Value 节点',
      summary: '请查看 6 张截图后拍板',
      version: 1,
      updatedAt: decisionUpdatedAt,
      createdAt: 900,
      artifacts: [mdAbs, shotAbs],
      options: [{ id: 'opt_1', title: '保留现状', summary: '维持隐藏' }],
    };
    const worker = {
      id: '5db95f26-8cf2-4176-a6ed-4603a7df711c',
      projectId: 'opentest',
      role: 'worker',
      title: '#1782 repro',
      status: runningWorkerStatus,
      executionStatus: runningWorkerStatus,
      updatedAt: decisionUpdatedAt,
      operational: { status: runningWorkerStatus, subLabel: runningWorkerStatus === 'running' ? '执行中' : '空闲', rank: runningWorkerStatus === 'running' ? 3 : 2, guidance: null },
      display: {
        refKey: '#1782',
        shortTitle: 'DSV 复现',
        displayTitle: '#1782 DSV 复现',
        shortId: '5db95f26…711c',
        oneLineSummary: '完成 6 图取证',
        listChips: [],
        blocks: [{ title: '视觉取证', tone: 'ok', markdown: `详见 \`${shotAbs}\` 与 \`${mdRel}\`。` }],
        commits: [],
        artifacts: [
          { name: 'repro-visual-evidence-1782.md', rawPath: mdRel, relativePath: mdRel, readable: true },
          { name: '01-s310003-empty-type-tree-hidden.png', rawPath: shotRel, relativePath: shotRel, readable: true },
        ],
      },
    };
    const biz = {
      id: 'biz:1782',
      projectId: 'opentest',
      title: '#1782 DSV 复现',
      version: 1,
      trustLevel: 'supervised',
      source: { kind: 'manual', text: '#1782', createdAt: 800 },
      lifecycle: { kind: 'active', summary: '待拍板', at: 950, authorTaskId: 'coord-1' },
      owner: { taskId: 'coord-1', title: 'OpenTest 协调者' },
      project: { id: 'opentest', name: 'OpenTest', directory: 'D:\\ws' },
      workers: [worker],
      openDecision: decision,
      recentDecisions: [],
      rollup: { status: 'attention', subLabel: '待拍板', rank: 5, counts: { attention: 1, failed: 0, running: runningWorkerStatus === 'running' ? 1 : 0, idle: runningWorkerStatus === 'idle' ? 1 : 0, completed: 0 }, note: '' },
      updatedAt: decisionUpdatedAt,
      display: {
        refKey: '#1782',
        shortTitle: 'DSV 复现',
        displayTitle: '#1782 DSV 复现',
        shortId: 'biz:1782',
        listSubtitle: '待拍板',
        listChips: [],
        delivery: {
          goalOneLiner: '待拍板',
          commits: [],
          codeStatusText: '',
          testSummary: { headline: '', detail: null, shortTag: null, tone: 'neutral' },
          issue: null,
          issueSummary: null,
          cleanup: { done: false, label: '' },
          nextStep: '',
          caveat: null,
        },
        blocks: [],
        artifacts: worker.display.artifacts,
        sourceKindLabel: '手工指令',
        sourcePreview: '#1782',
        singleWorkerDeduped: true,
      },
    };
    return {
      dataDir,
      now: decisionUpdatedAt + 100,
      runtime: null,
      projects: [{ id: 'opentest', name: 'OpenTest', directory: 'D:\\ws', coordinatorTaskId: 'coord-1', members: [], tasks: [worker] }],
      tasks: [worker],
      businessTasks: [biz],
      unassociatedWorkers: [],
      openDecisions: [decision],
      recentDecisions: [],
      pendingNativeApprovals: [],
      deliveryQueues: [],
    };
  };

  class FakeEventSource {
    static readonly OPEN = 1;
    static readonly CLOSED = 2;
    readyState = 1;
    onopen = () => {};
    onerror = () => {};
    listeners = new Map<string, ((msg: { data: string }) => void)[]>();
    constructor(readonly url: string) {}
    close() { this.readyState = 2; }
    addEventListener(name: string, fn: (msg: { data: string }) => void) {
      const list = this.listeners.get(name) ?? [];
      list.push(fn);
      this.listeners.set(name, list);
    }
  }

  let intervalCb: (() => void) | null = null;
  const context = createContext({
    document: {
      getElementById: findById,
      createElement: (tag: string) => new MockElement(tag),
      createDocumentFragment: () => new MockElement('fragment'),
      createTextNode: (text: string) => { const n = new MockElement('#text'); n.textContent = text; return n; },
      querySelector: () => null,
      querySelectorAll: () => new MockNodeList<MockElement>(),
      addEventListener() {},
      activeElement: null,
      documentElement: new MockElement('html'),
    },
    navigator: { clipboard: { writeText: async () => {} } },
    window: {
      addEventListener() {},
      removeEventListener() {},
      setInterval: (fn: () => void) => { intervalCb = fn; return 1; },
      setTimeout: (fn: () => void) => { void fn; return 1; },
      clearTimeout() {},
      innerWidth: 1440,
      location: { hash: '', search: '' },
    },
    EventSource: FakeEventSource,
    fetch: async (url: string) => {
      fetchedUrls.push(url);
      if (url === '/api/snapshot') {
        return { ok: true, status: 200, json: async () => makeSnapshot(), headers: { get: () => null } };
      }
      if (url.startsWith('/api/artifacts?')) {
        const q = decodeURIComponent(url.slice('/api/artifacts?path='.length));
        if (q.endsWith('.png')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              kind: 'image',
              name: '01-s310003-empty-type-tree-hidden.png',
              relativePath: shotRel,
              mimeType: 'image/png',
              sizeBytes: 129545,
            }),
          };
        }
        if (q.endsWith('.md')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              name: 'repro-visual-evidence-1782.md',
              relativePath: mdRel,
              content: `### 截图\n- 绝对路径：\`${shotAbs}\`\n- 相对路径：[图01](screenshots/01-s310003-empty-type-tree-hidden.png)\n- 危险链接：[xss](javascript:alert(1))`,
              truncated: false,
              sizeBytes: 256,
            }),
          };
        }
      }
      return { ok: false, status: 404, json: async () => ({ error: 'not found' }) };
    },
  });

  runInContext(dashboardScript, context);
  await new Promise<void>(resolve => setImmediate(resolve));

  // Switch to Focus mode
  getEl('mode-focus-btn').click();
  await new Promise<void>(resolve => setImmediate(resolve));

  const focusPane = getEl('focus-inbox-pane');
  const focusChips = focusPane.descendants().filter(el => el.dataset.artifactPath);
  // Deduplicated: md + png should appear once each (not duplicated between decision.artifacts and biz.display.artifacts)
  const pngChips = focusChips.filter(el => el.dataset.artifactPath?.includes('01-s310003-empty-type-tree-hidden.png'));
  assert.equal(pngChips.length, 1, 'PNG chip should be deduplicated across decision.artifacts and biz.display.artifacts');
  assert.match(pngChips[0]!.textContent, /🖼/);

  // Click PNG chip -> opens #focus-artifact-sheet with image
  pngChips[0]!.click();
  await new Promise<void>(resolve => setImmediate(resolve));

  const sheetBefore = findById('focus-artifact-sheet');
  assert.ok(sheetBefore);
  assert.equal(sheetBefore.hidden, false);
  assert.ok(sheetBefore.descendants().some(el => el.tagName === 'img' && el.src.includes('/api/artifacts/raw?path=')));

  // Simulate background poll changing runningCount AND decision.updatedAt (forces Focus re-render)
  runningWorkerStatus = 'idle';
  decisionUpdatedAt = 2000;
  assert.ok(intervalCb, 'expected polling interval');
  await (intervalCb as () => Promise<void> | void)();
  await new Promise<void>(resolve => setImmediate(resolve));

  const sheetAfter = findById('focus-artifact-sheet');
  assert.ok(sheetAfter);
  assert.equal(sheetAfter.hidden, false, 'Focus artifact sheet must stay open after background refresh');
  assert.equal(sheetAfter, sheetBefore, 'Existing open focus artifact sheet DOM node should be preserved across re-render');
  assert.ok(sheetAfter.descendants().some(el => el.tagName === 'img' && el.src.includes('/api/artifacts/raw?path=')));

  // Now open the Markdown report inside Focus and verify inline backtick & relative image paths render as clickable preview chips
  const mdChip = focusPane.descendants().find(el => el.dataset.artifactPath?.includes('repro-visual-evidence-1782.md'));
  assert.ok(mdChip);
  mdChip.click();
  await new Promise<void>(resolve => setImmediate(resolve));

  const focusBody = findById('focus-artifact-body');
  assert.ok(focusBody);
  const inlineImgChips = focusBody.descendants().filter(el => el.dataset.artifactPath?.includes('01-s310003-empty-type-tree-hidden.png'));
  assert.equal(inlineImgChips.length, 2, 'Both backtick Windows path and relative Markdown link inside report should become clickable image preview chips');
  assert.equal(focusBody.descendants().some(el => el.tagName === 'a' && el.href.startsWith('javascript:')), false, 'javascript: links must remain stripped');

  // Click an inline image chip inside the Markdown report -> switches preview directly to the PNG image
  inlineImgChips[0]!.click();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(findById('focus-artifact-sheet')?.hidden, false);
  assert.ok(findById('focus-artifact-body')?.descendants().some(el => el.tagName === 'img' && el.src.includes('/api/artifacts/raw?path=')));

  // Switch back to Panorama workbench, open business drawer -> switch to overview tab and verify #artifact-sheet opens inside right inspector
  getEl('mode-panorama-btn').click();
  await new Promise<void>(resolve => setImmediate(resolve));
  const bizRow = getEl('primary-pane').descendants().find(el => el.dataset.selectBusiness === 'biz:1782');
  assert.ok(bizRow);
  bizRow.click();
  await new Promise<void>(resolve => setImmediate(resolve));
  const overviewTabBtn = getEl('drawer-tabs').descendants().find(el => el.dataset.drawerTab === 'overview');
  assert.ok(overviewTabBtn, 'expected overview drawer tab button');
  overviewTabBtn.click();
  await new Promise<void>(resolve => setImmediate(resolve));
  const overviewPngChip = getEl('business-overview').descendants().find(el => el.dataset.artifactPath?.includes('01-s310003-empty-type-tree-hidden.png'));
  assert.ok(overviewPngChip, 'Business overview should render readable PNG chip');
  assert.match(overviewPngChip.textContent, /🖼/);
  overviewPngChip.click();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(getEl('artifact-sheet').hidden, false);
  assert.equal(getEl('right-inspector').classList.contains('closed'), false);
  assert.ok(getEl('artifact-body').descendants().some(el => el.tagName === 'img' && el.src.includes('/api/artifacts/raw?path=')));
});
