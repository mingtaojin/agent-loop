import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Script, createContext } from 'node:vm';
import { dashboardCss, dashboardHtml, dashboardScript } from '../src/dashboard/page.js';
import { MockNodeList } from './helpers/dom-node-list.js';

class SplitMockElement {
  private _children: SplitMockElement[] = [];
  private _text = '';
  id = '';
  className = '';
  value = '';
  hidden = false;
  disabled = false;
  open = false;
  type = '';
  title = '';
  scrollTop = 200;
  scrollHeight = 400;
  clientHeight = 200;
  focused = false;
  capturedPointerIds = new Set<number>();
  styleVars = new Map<string, string>();
  style: Record<string, unknown>;
  dataset: Record<string, string> = {};
  attributes = new Map<string, string>();
  listeners = new Map<string, ((event?: unknown) => void)[]>();

  classList = {
    add: (...names: string[]) => {
      const s = new Set(this.className.split(/\s+/).filter(Boolean));
      for (const n of names) if (n) s.add(n);
      this.className = [...s].join(' ');
    },
    remove: (...names: string[]) => {
      const s = new Set(this.className.split(/\s+/).filter(Boolean));
      for (const n of names) s.delete(n);
      this.className = [...s].join(' ');
    },
    toggle: (name: string, force?: boolean) => {
      const s = new Set(this.className.split(/\s+/).filter(Boolean));
      const next = force !== undefined ? force : !s.has(name);
      if (next) s.add(name);
      else s.delete(name);
      this.className = [...s].join(' ');
      return next;
    },
    contains: (name: string) => this.className.split(/\s+/).filter(Boolean).includes(name),
  };

  constructor(readonly tagName = 'div') {
    const vars = this.styleVars;
    this.style = {
      setProperty(name: string, value: string) {
        vars.set(name, String(value));
      },
      getPropertyValue(name: string) {
        return vars.get(name) ?? '';
      },
    };
  }

  private flatten(children: SplitMockElement[]): SplitMockElement[] {
    const out: SplitMockElement[] = [];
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

  get childNodes(): MockNodeList<SplitMockElement> {
    return new MockNodeList(this._children);
  }
  get textContent(): string {
    return this._children.length ? this._children.map(c => c.textContent).join('') : this._text;
  }
  set textContent(value: string) {
    this._text = String(value ?? '');
    this._children = [];
  }
  append(...children: SplitMockElement[]) {
    this._children.push(...this.flatten(children));
  }
  replaceChildren(...children: SplitMockElement[]) {
    this._text = '';
    this._children = this.flatten(children);
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, String(value));
  }
  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }
  removeAttribute(name: string) {
    this.attributes.delete(name);
  }
  addEventListener(name: string, listener: (event?: unknown) => void) {
    const list = this.listeners.get(name) ?? [];
    list.push(listener);
    this.listeners.set(name, list);
  }
  removeEventListener(name: string, listener: (event?: unknown) => void) {
    const list = this.listeners.get(name);
    if (!list) return;
    this.listeners.set(name, list.filter(fn => fn !== listener));
  }
  setPointerCapture(pointerId: number) {
    this.capturedPointerIds.add(pointerId);
  }
  releasePointerCapture(pointerId: number) {
    this.capturedPointerIds.delete(pointerId);
  }
  hasPointerCapture(pointerId: number) {
    return this.capturedPointerIds.has(pointerId);
  }
  focus() {
    this.focused = true;
  }
  dispatch(name: string, event: Record<string, unknown> = {}) {
    const payload = {
      target: this,
      preventDefault() {},
      stopPropagation() {},
      ...event,
    };
    for (const listener of [...(this.listeners.get(name) ?? [])]) {
      listener(payload);
    }
  }
  click() {
    this.dispatch('click');
  }
  descendants(): SplitMockElement[] {
    const out: SplitMockElement[] = [];
    const visit = (list: SplitMockElement[]) => {
      for (const child of list) {
        out.push(child);
        visit(child._children);
      }
    };
    visit(this._children);
    return out;
  }
}

function createSplitHarness(options: {
  innerWidth?: number;
  storage?: Map<string, string>;
  snapshot?: Record<string, unknown>;
} = {}) {
  const storage = options.storage ?? new Map<string, string>();
  const elements = new Map<string, SplitMockElement>();
  const getEl = (id: string): SplitMockElement => {
    let el = elements.get(id);
    if (!el) {
      el = new SplitMockElement('div');
      el.id = id;
      elements.set(id, el);
    }
    return el;
  };
  const dynamicIds = new Set([
    'focus-queue-col',
    'focus-queue-restore-btn',
    'focus-queue-close-btn',
  ]);
  const findById = (id: string): SplitMockElement | null => {
    for (const root of elements.values()) {
      const hit = root.descendants().find(d => d.id === id);
      if (hit) return hit;
    }
    if (elements.has(id)) return elements.get(id)!;
    return null;
  };

  getEl('intake-modal-backdrop').hidden = true;
  getEl('intake-rules-btn').hidden = true;
  getEl('focus-inbox-pane').hidden = true;
  getEl('inspector-drawer').hidden = true;
  getEl('artifact-sheet').hidden = true;
  getEl('runtime-popover').hidden = true;
  getEl('right-inspector-sash').hidden = true;
  getEl('rail-sash').setAttribute('role', 'separator');
  getEl('rail-sash').setAttribute('aria-orientation', 'vertical');
  getEl('right-inspector-sash').setAttribute('role', 'separator');
  getEl('right-inspector-sash').setAttribute('aria-orientation', 'vertical');
  getEl('follow-pill').textContent = '● 粘底追踪中';

  const docEl = new SplitMockElement('html');
  const bodyEl = new SplitMockElement('body');
  const windowListeners = new Map<string, ((event?: unknown) => void)[]>();
  const rafQueue: ((ts: number) => void)[] = [];
  let nextRafId = 1;
  const rafMap = new Map<number, (ts: number) => void>();

  const defaultSnapshot = options.snapshot ?? {
    generatedAt: '2026-12-21T06:00:00.000Z',
    dataDir: '/tmp/test',
    runtime: { status: 'healthy', online: true, detail: 'ok' },
    projects: [{ id: 'proj-1', name: 'OpenTest', coordinatorTaskId: 'coord-1', directory: '/tmp/repo' }],
    coordinators: [{
      id: 'coord-1',
      projectId: 'proj-1',
      role: 'coordinator',
      title: 'OpenTest 主协调者',
      status: 'running',
      updatedAt: '2026-12-21T06:00:00.000Z',
      display: { shortTitle: 'OpenTest 主协调者', fullTitle: 'OpenTest 主协调者' },
      operational: { status: 'running', subLabel: '运行中' },
    }],
    tasks: [{
      id: 'coord-1',
      projectId: 'proj-1',
      role: 'coordinator',
      title: 'OpenTest 主协调者',
      status: 'running',
      updatedAt: '2026-12-21T06:00:00.000Z',
      display: { shortTitle: 'OpenTest 主协调者', fullTitle: 'OpenTest 主协调者' },
      operational: { status: 'running', subLabel: '运行中' },
    }],
    businessTasks: [{
      id: 'biz-1',
      projectId: 'proj-1',
      title: '相位谱越界校验策略确认',
      trustLevel: 'supervised',
      updatedAt: '2026-12-21T06:00:00.000Z',
      lifecycle: { kind: 'active' },
      source: { kind: 'issue', repository: 'crysound/OpenTest', number: 1542, url: 'https://github.com/crysound/OpenTest/issues/1542' },
      workers: [],
      openDecision: {
        id: 'dec-1',
        businessTaskId: 'biz-1',
        projectId: 'proj-1',
        title: '越界输入应报错拦截还是自动修正？',
        version: 1,
        status: 'open',
        updatedAt: '2026-12-21T06:00:00.000Z',
        options: [{ id: 'opt-a', label: '报错拦截' }],
      },
      rollup: { status: 'attention', subLabel: '待拍板', counts: { running: 0, attention: 1, failed: 0, idle: 0, completed: 0 } },
      display: { refKey: '#1542', shortTitle: '相位谱越界校验策略确认', fullTitle: '#1542 相位谱越界校验策略确认' },
    }],
    openDecisions: [{
      id: 'dec-1',
      businessTaskId: 'biz-1',
      projectId: 'proj-1',
      title: '越界输入应报错拦截还是自动修正？',
      version: 1,
      status: 'open',
      updatedAt: 1797832800000,
      options: [{ id: 'opt-a', label: '报错拦截' }],
    }],
    pendingNativeApprovals: [],
    deliveryQueue: [],
  };

  const windowObj: Record<string, unknown> = {
    innerWidth: options.innerWidth ?? 1520,
    localStorage: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => { storage.set(k, String(v)); },
      removeItem: (k: string) => { storage.delete(k); },
    },
    location: { hash: '', search: '' },
    addEventListener(name: string, fn: (event?: unknown) => void) {
      const list = windowListeners.get(name) ?? [];
      list.push(fn);
      windowListeners.set(name, list);
    },
    removeEventListener(name: string, fn: (event?: unknown) => void) {
      const list = windowListeners.get(name);
      if (!list) return;
      windowListeners.set(name, list.filter(f => f !== fn));
    },
    setInterval: () => 1,
    clearInterval: () => {},
    setTimeout: () => 1,
    clearTimeout: () => {},
    requestAnimationFrame(cb: (ts: number) => void) {
      const id = nextRafId++;
      rafMap.set(id, cb);
      rafQueue.push(cb);
      return id;
    },
    cancelAnimationFrame(id: number) {
      const cb = rafMap.get(id);
      if (cb) {
        rafMap.delete(id);
        const idx = rafQueue.indexOf(cb);
        if (idx >= 0) rafQueue.splice(idx, 1);
      }
    },
  };

  class FakeEventSource {
    addEventListener() {}
    close() {}
  }

  const context = createContext({
    window: windowObj,
    document: {
      hidden: false,
      documentElement: docEl,
      body: bodyEl,
      activeElement: null,
      getElementById: (id: string) => findById(id) ?? (dynamicIds.has(id) ? null : getEl(id)),
      createElement: (tag: string) => new SplitMockElement(tag),
      createDocumentFragment: () => new SplitMockElement('fragment'),
      querySelector: () => null,
      addEventListener() {},
      removeEventListener() {},
    },
    localStorage: windowObj.localStorage,
    requestAnimationFrame: windowObj.requestAnimationFrame,
    cancelAnimationFrame: windowObj.cancelAnimationFrame,
    EventSource: FakeEventSource,
    URLSearchParams,
    fetch: async (url: string) => {
      if (url.includes('/api/snapshot')) {
        return { ok: true, status: 200, headers: { get: () => null }, json: async () => defaultSnapshot };
      }
      if (url.includes('/api/tasks/')) {
        const coords = (defaultSnapshot.coordinators as unknown[] | undefined) ?? [];
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          json: async () => ({
            task: coords[0],
            threadId: 'thread-1',
            entries: [],
          }),
        };
      }
      return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ items: [] }) };
    },
    navigator: { clipboard: { writeText: async () => {} } },
    setTimeout: windowObj.setTimeout,
    clearTimeout: windowObj.clearTimeout,
    setInterval: windowObj.setInterval,
    clearInterval: windowObj.clearInterval,
    console,
  });

  new Script(dashboardScript, { filename: 'ui-script.js' }).runInContext(context);

  const flushRaf = () => {
    while (rafQueue.length > 0) {
      const cb = rafQueue.shift()!;
      for (const [id, fn] of rafMap.entries()) {
        if (fn === cb) { rafMap.delete(id); break; }
      }
      cb(16);
    }
  };

  const resizeViewport = (nextWidth: number) => {
    windowObj.innerWidth = nextWidth;
    for (const fn of [...(windowListeners.get('resize') ?? [])]) {
      fn();
    }
    flushRaf();
  };

  const settle = async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve();
    flushRaf();
  };

  return {
    context,
    docEl,
    bodyEl,
    storage,
    getEl,
    findById,
    flushRaf,
    settle,
    resizeViewport,
  };
}

test('split view HTML, CSS, and script ship standard sashes, container queries, 980px/68ch measure, and remove legacy drawer-resizer', () => {
  // Legacy drawer-resizer code fully removed
  assert.doesNotMatch(dashboardHtml, /drawer-resizer/);
  assert.doesNotMatch(dashboardCss, /\.drawer-resizer/);
  assert.doesNotMatch(dashboardScript, /drawer-resizer|drawerWidth/);

  // Security invariants preserved
  assert.doesNotMatch(dashboardHtml, /\bstyle\s*=/i);
  assert.doesNotMatch(dashboardScript, /\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/);

  // Standard WAI-ARIA sashes and single persistent topbar sidebar toggle in HTML
  assert.match(dashboardHtml, /id="workbench-topbar"/);
  assert.equal((dashboardHtml.match(/id="rail-toggle-btn"/g) ?? []).length, 1);
  assert.doesNotMatch(dashboardHtml, /empty-rail-toggle|focus-rail-toggle-btn/);
  assert.doesNotMatch(dashboardScript, /empty-rail-toggle|focus-rail-toggle-btn/);
  assert.match(dashboardHtml, /id="rail-sash"[^>]*role="separator"[^>]*aria-orientation="vertical"/);
  assert.match(dashboardHtml, /id="right-inspector-sash"[^>]*role="separator"[^>]*aria-orientation="vertical"/);

  // CSS design tokens, 1px hairline + 8px hit zone, hover delay, 980px card cap & 68ch prose measure, Container Queries
  assert.match(dashboardCss, /--rail-width:\s*340px/);
  assert.match(dashboardCss, /--right-inspector-width:\s*368px/);
  assert.match(dashboardCss, /--focus-queue-width:\s*324px/);
  assert.match(dashboardCss, /--center-content-max:\s*980px/);
  assert.match(dashboardCss, /--prose-measure:\s*68ch/);
  assert.doesNotMatch(dashboardCss, /740px/);
  assert.match(dashboardCss, /container-type:\s*inline-size;\s*container-name:\s*rail;/);
  assert.match(dashboardCss, /@container rail \(max-width:\s*295px\)/);
  assert.match(dashboardCss, /@container rail \(min-width:\s*396px\)/);
  assert.match(dashboardCss, /body\.is-resizing\s*,\s*body\.is-resizing\s*\*/);
});

test('Pointer Capture sash dragging updates CSS vars per frame, preserves live log follow, supports snap-to-collapse, double-click reset, and WAI-ARIA keyboard steps', async () => {
  const storage = new Map<string, string>();
  const h = createSplitHarness({ innerWidth: 1520, storage });
  await h.settle();

  // Default widened widths applied
  assert.equal(h.docEl.styleVars.get('--rail-width'), '340px');
  assert.equal(h.getEl('rail-sash').hidden, false);
  assert.equal(h.getEl('rail-sash').getAttribute('aria-valuenow'), '340');

  // Open an actor drawer in live tab and open right inspector
  (h.context as { selectEntity: (k: string, id: string) => void }).selectEntity('actor', 'coord-1');
  await h.settle();
  h.getEl('right-insp-toggle-btn').click();
  h.flushRaf();

  assert.equal(h.getEl('right-inspector').classList.contains('closed'), false);
  assert.equal(h.getEl('right-inspector-sash').hidden, false);
  assert.equal(h.docEl.styleVars.get('--right-inspector-width'), '368px');

  // Drag left rail sash wider with Pointer Capture while simulating reflow scroll jitter on #output
  const railSash = h.getEl('rail-sash');
  const outputEl = h.getEl('output');
  outputEl.scrollHeight = 1200;
  outputEl.clientHeight = 300;
  outputEl.scrollTop = 900;

  railSash.dispatch('pointerdown', { pointerId: 7, pointerType: 'mouse', button: 0, clientX: 340 });
  assert.equal(railSash.hasPointerCapture(7), true);
  assert.equal(h.bodyEl.classList.contains('is-resizing'), true);
  assert.equal(railSash.classList.contains('dragging'), true);

  railSash.dispatch('pointermove', { pointerId: 7, clientX: 430 });
  // Simulate height growth & scroll event caused by text reflow while resizing
  outputEl.scrollHeight = 1400;
  outputEl.scrollTop = 900;
  outputEl.dispatch('scroll');
  h.flushRaf();

  assert.equal(h.docEl.styleVars.get('--rail-width'), '430px');
  assert.equal(railSash.getAttribute('aria-valuenow'), '430');
  // Bottom-follow must remain locked on and pinned to bottom!
  assert.equal(outputEl.scrollTop, 1400);
  assert.equal(h.getEl('follow-pill').textContent, '● 粘底追踪中');

  railSash.dispatch('pointerup', { pointerId: 7 });
  h.flushRaf();

  assert.equal(railSash.hasPointerCapture(7), false);
  assert.equal(h.bodyEl.classList.contains('is-resizing'), false);
  const savedAfterDrag = JSON.parse(storage.get('agent-loop-split-layout-v1') || '{}');
  assert.equal(savedAfterDrag.rail, 430);

  // Snap-to-Collapse: drag left rail below 185px threshold -> collapses & syncs toggle button without erasing saved 430px
  railSash.dispatch('pointerdown', { pointerId: 8, pointerType: 'mouse', button: 0, clientX: 430 });
  railSash.dispatch('pointermove', { pointerId: 8, clientX: 120 });
  h.flushRaf();
  assert.equal(railSash.classList.contains('snap-collapse'), true);
  assert.equal(h.getEl('rail').classList.contains('snap-collapse-preview'), true);

  railSash.dispatch('pointerup', { pointerId: 8 });
  h.flushRaf();
  assert.equal(h.getEl('rail').classList.contains('collapsed'), true);
  assert.equal(railSash.hidden, true);
  assert.equal(h.getEl('rail-toggle-btn').getAttribute('aria-expanded'), 'false');
  assert.equal(JSON.parse(storage.get('agent-loop-split-layout-v1') || '{}').rail, 430);

  // Reopen via synced toggle button -> restores 430px
  h.getEl('rail-toggle-btn').click();
  h.flushRaf();
  assert.equal(h.getEl('rail').classList.contains('collapsed'), false);
  assert.equal(h.docEl.styleVars.get('--rail-width'), '430px');

  // Double-Click Reset restores default 340px
  railSash.dispatch('dblclick');
  h.flushRaf();
  assert.equal(h.docEl.styleVars.get('--rail-width'), '340px');
  assert.equal(JSON.parse(storage.get('agent-loop-split-layout-v1') || '{}').rail, 340);

  // WAI-ARIA keyboard resizing on right inspector sash (direction = -1: ArrowLeft widens, Shift+ArrowLeft widens by 48)
  const rightSash = h.getEl('right-inspector-sash');
  rightSash.dispatch('keydown', { key: 'ArrowLeft', shiftKey: false });
  assert.equal(h.docEl.styleVars.get('--right-inspector-width'), '384px');
  rightSash.dispatch('keydown', { key: 'ArrowLeft', shiftKey: true });
  assert.equal(h.docEl.styleVars.get('--right-inspector-width'), '432px');
  rightSash.dispatch('keydown', { key: 'Home' });
  assert.equal(h.docEl.styleVars.get('--right-inspector-width'), '300px');
  rightSash.dispatch('keydown', { key: '0' });
  assert.equal(h.docEl.styleVars.get('--right-inspector-width'), '368px');
  rightSash.dispatch('keydown', { key: 'Enter' });
  assert.equal(h.getEl('right-inspector').classList.contains('closed'), true);
  assert.equal(h.getEl('right-insp-toggle-btn').focused, true);
});

test('Layout Persistence, Layout Priority compression (right before rail, center >= 480px), and 1200/880 floating fallback preserve wide preferences', async () => {
  const storage = new Map<string, string>([
    ['agent-loop-split-layout-v1', JSON.stringify({ rail: 460, right: 480, focusQueue: 400 })],
  ]);
  const h = createSplitHarness({ innerWidth: 1600, storage });
  await h.settle();

  // Persisted rail width restored automatically
  assert.equal(h.docEl.styleVars.get('--rail-width'), '460px');

  // Open entity + right inspector -> both docked at full saved preference (460 + 480 + 2 = 942; center = 658 >= 480)
  (h.context as { selectEntity: (k: string, id: string) => void }).selectEntity('actor', 'coord-1');
  await h.settle();
  h.getEl('right-insp-toggle-btn').click();
  h.flushRaf();
  assert.equal(h.docEl.styleVars.get('--rail-width'), '460px');
  assert.equal(h.docEl.styleVars.get('--right-inspector-width'), '480px');

  // Shrink viewport to 1240px: 460 + 480 + 2 = 942 -> center would be 298 (< 480, deficit 182).
  // Layout Priority shrinks right first (480 -> 300, -180), then rail (460 -> 458, -2) to guarantee center = 480px.
  h.resizeViewport(1240);
  assert.equal(h.docEl.styleVars.get('--right-inspector-width'), '300px');
  assert.equal(h.docEl.styleVars.get('--rail-width'), '458px');
  // Saved wide preferences in localStorage must NOT be overwritten
  assert.deepEqual(JSON.parse(storage.get('agent-loop-split-layout-v1') || '{}'), { rail: 460, right: 480, focusQueue: 400 });

  // Shrink below 1200px (1120px): right inspector switches to floating overlay and hides its sash
  h.resizeViewport(1120);
  assert.equal(h.getEl('right-inspector').classList.contains('floating'), true);
  assert.equal(h.getEl('right-inspector-sash').hidden, true);
  assert.equal(h.getEl('rail').classList.contains('floating'), false);
  assert.equal(h.getEl('rail-sash').hidden, false);
  assert.equal(h.docEl.styleVars.get('--rail-width'), '460px');

  // Shrink below 880px (820px): rail switches to floating drawer and hides its sash
  h.resizeViewport(820);
  assert.equal(h.getEl('rail').classList.contains('floating'), true);
  assert.equal(h.getEl('rail-sash').hidden, true);
  assert.deepEqual(JSON.parse(storage.get('agent-loop-split-layout-v1') || '{}'), { rail: 460, right: 480, focusQueue: 400 });

  // Widen back to 1600px: full wide-screen preferences restore cleanly!
  h.resizeViewport(1600);
  assert.equal(h.getEl('rail').classList.contains('floating'), false);
  assert.equal(h.getEl('right-inspector').classList.contains('floating'), false);
  assert.equal(h.getEl('rail-sash').hidden, false);
  assert.equal(h.getEl('right-inspector-sash').hidden, false);
  assert.equal(h.docEl.styleVars.get('--rail-width'), '460px');
  assert.equal(h.docEl.styleVars.get('--right-inspector-width'), '480px');
});

test('Focus Inbox reuses unified #rail and #rail-sash with drag, snap-to-collapse, restore, double-click reset, narrow fallback, and Focus Zero auto-collapse', async () => {
  const storage = new Map<string, string>();
  const h = createSplitHarness({ innerWidth: 1520, storage });
  await h.settle();

  // Switch to Focus Inbox mode
  h.getEl('mode-focus-btn').click();
  h.flushRaf();

  assert.equal(h.getEl('rail-panorama-body').hidden, true);
  assert.equal(h.getEl('rail-focus-body').hidden, false);
  assert.equal(h.getEl('rail').classList.contains('is-focus-mode'), true);
  assert.equal(h.getEl('inspector-drawer').hidden, true);
  assert.equal(h.getEl('workspace-empty').hidden, true);

  const railSash = h.getEl('rail-sash');
  const focusQueue = h.findById('focus-queue-col');
  assert.ok(focusQueue, 'Expected focus-queue-col inside #rail-focus-body');
  assert.equal(railSash.getAttribute('role'), 'separator');
  assert.equal(railSash.getAttribute('aria-controls'), 'focus-queue-col');
  assert.equal(railSash.hidden, false);
  assert.equal(h.docEl.styleVars.get('--focus-queue-width'), '324px');

  // Drag unified #rail-sash wider to 410px
  railSash.dispatch('pointerdown', { pointerId: 3, pointerType: 'mouse', button: 0, clientX: 324 });
  railSash.dispatch('pointermove', { pointerId: 3, clientX: 410 });
  h.flushRaf();
  railSash.dispatch('pointerup', { pointerId: 3 });
  h.flushRaf();
  assert.equal(h.docEl.styleVars.get('--focus-queue-width'), '410px');
  assert.equal(JSON.parse(storage.get('agent-loop-split-layout-v1') || '{}').focusQueue, 410);

  // Snap-to-Collapse hides unified #rail + queue and exposes restore button
  railSash.dispatch('pointerdown', { pointerId: 4, pointerType: 'mouse', button: 0, clientX: 410 });
  railSash.dispatch('pointermove', { pointerId: 4, clientX: 120 });
  h.flushRaf();
  railSash.dispatch('pointerup', { pointerId: 4 });
  h.flushRaf();
  assert.equal(h.getEl('rail').classList.contains('collapsed'), true);
  assert.equal(focusQueue.classList.contains('collapsed'), true);
  assert.equal(railSash.hidden, true);
  const restoreBtn = h.findById('focus-queue-restore-btn');
  assert.ok(restoreBtn && restoreBtn.hidden === false, 'Expected restore button visible when focus queue collapsed');

  // Restore via button -> restores 410px, collapse & restore via global #rail-toggle-btn, then double-click resets to 324px
  restoreBtn.click();
  h.flushRaf();
  assert.equal(h.getEl('rail').classList.contains('collapsed'), false);
  assert.equal(focusQueue.classList.contains('collapsed'), false);
  assert.equal(h.docEl.styleVars.get('--focus-queue-width'), '410px');

  h.getEl('rail-toggle-btn').click();
  h.flushRaf();
  assert.equal(h.getEl('rail').classList.contains('collapsed'), true);
  h.getEl('rail-toggle-btn').click();
  h.flushRaf();
  assert.equal(h.getEl('rail').classList.contains('collapsed'), false);

  railSash.dispatch('dblclick');
  h.flushRaf();
  assert.equal(h.docEl.styleVars.get('--focus-queue-width'), '324px');

  // Narrow viewport (< 880px) hides rail sash and applies narrow-fallback without overwriting saved width
  h.resizeViewport(820);
  assert.equal(railSash.hidden, true);
  assert.equal(focusQueue.classList.contains('narrow-fallback'), true);
  assert.equal(JSON.parse(storage.get('agent-loop-split-layout-v1') || '{}').focusQueue, 324);

  // Focus Zero State auto-collapses #rail & hides #rail-sash; clicking #rail-toggle-btn switches cleanly to Panorama
  const zeroHarness = createSplitHarness({
    innerWidth: 1520,
    snapshot: {
      generatedAt: '2026-12-21T06:00:00.000Z',
      dataDir: '/tmp/test',
      runtime: { status: 'healthy', online: true, detail: 'ok' },
      projects: [{ id: 'proj-1', name: 'OpenTest', coordinatorTaskId: 'coord-1', directory: '/tmp/repo' }],
      coordinators: [],
      tasks: [{
        id: 'coord-1',
        projectId: 'proj-1',
        role: 'coordinator',
        title: 'OpenTest 主协调者',
        status: 'running',
        updatedAt: '2026-12-21T06:00:00.000Z',
        operational: { status: 'running', subLabel: '运行中' },
      }],
      businessTasks: [],
      openDecisions: [],
      pendingNativeApprovals: [],
      deliveryQueues: [],
    },
  });
  await zeroHarness.settle();
  zeroHarness.getEl('mode-focus-btn').click();
  zeroHarness.flushRaf();
  assert.equal(zeroHarness.getEl('rail').classList.contains('collapsed'), true);
  assert.equal(zeroHarness.getEl('rail-sash').hidden, true);
  assert.equal(zeroHarness.getEl('rail-focus-body').hidden, true);
  assert.equal(zeroHarness.getEl('rail-panorama-body').hidden, true);
  assert.equal(zeroHarness.getEl('focus-inbox-pane').hidden, false);
  assert.equal(zeroHarness.getEl('inspector-drawer').hidden, true);
  assert.equal(zeroHarness.getEl('workspace-empty').hidden, true);

  zeroHarness.getEl('rail-toggle-btn').click();
  zeroHarness.flushRaf();
  assert.equal(zeroHarness.getEl('focus-inbox-pane').hidden, true);
  assert.equal(zeroHarness.getEl('rail-panorama-body').hidden, false);
  assert.equal(zeroHarness.getEl('rail').classList.contains('collapsed'), false);
  assert.equal(zeroHarness.getEl('workspace-empty').hidden, false);
});
