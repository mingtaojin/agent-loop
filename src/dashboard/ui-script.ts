export const dashboardScript = String.raw`
'use strict';

const $ = id => document.getElementById(id);

const THEME_STORAGE_KEY = 'agent-loop-workbench-theme';
const SIDEBAR_WIDTH_STORAGE_KEY = 'agent-loop-workbench-sidebar-width';
const SIDEBAR_DEFAULT_WIDTH = 380;
const SIDEBAR_MIN_WIDTH = 260;
const SIDEBAR_MAX_WIDTH = 560;
const MAX_STREAM_EVENTS = 500;
const MAX_HISTORY_EVENTS = 4000;
const ACTOR_PAGE_LIMIT = 80;
const BUSINESS_PAGE_LIMIT = 120;
const DETAIL_CACHE_LIMIT = 10;
const HISTORY_PREFETCH_PX = 360;
const SNAPSHOT_POLL_MS = 2000;
const CMDK_RENDER_LIMIT = 80;
const ARCHIVED_INITIAL_LIMIT = 30;
const ARCHIVED_PAGE_STEP = 60;
const RETRY_BASE_MS = 1000;
const RETRY_MAX_MS = 8000;

const OP_STATUS = {
  attention: { key: 'attention', rank: 5, label: '需人工介入', shortLabel: '人工介入' },
  failed:    { key: 'failed',    rank: 4, label: '执行失败',   shortLabel: '执行失败' },
  running:   { key: 'running',   rank: 3, label: '推进中',     shortLabel: '推进中' },
  idle:      { key: 'idle',      rank: 2, label: '待命',       shortLabel: '待命' },
  completed: { key: 'completed', rank: 1, label: '已归档',     shortLabel: '已归档' },
};

const RAW_TASK_LABELS = {
  pending: 'pending · 待启动',
  running: 'running · 执行中',
  idle: 'idle · 等待输入',
  paused: 'paused · 已暂停',
  failed: 'failed · 执行失败',
};

const RAW_EXEC_LABELS = {
  unbound: 'unbound · 未启动',
  idle: 'idle · 空闲',
  running: 'running · 执行中',
  completed: 'completed · 本轮结束',
  interrupted: 'interrupted · 已中断',
  failed: 'failed · 执行失败',
  unknown: 'unknown · 未知',
};

const RAW_COMP_LABELS = {
  open: 'open · 未正式结束',
  delivered: 'delivered · 已正式交付',
  terminated: 'terminated · 已明确终止',
};

const DISPOSITION_LABELS = {
  delivered: '已投递',
  sent: '已发送',
  pending: '排队中',
  sending: '发送中',
  delivering: '投递中',
  held: '待恢复',
  uncertain_barrier: '未确认屏障',
  uncertain: '未确认异常',
  failed: '投递失败',
  released_barrier: '已释放屏障',
  filtered_no_group: '无群静默过滤',
  retired_binding: '旧群/过期绑定',
  dropped_other: '投递异常丢弃',
};

let snapshot = null;
let snapshotEtag = '';
let snapshotStale = false;
let snapshotReceivedAt = 0;
let polling = false;
let snapshotIndex = {
  tasks: [],
  taskById: new Map(),
  projectById: new Map(),
  businessById: new Map(),
  businessByWorkerId: new Map(),
  unassociatedWorkers: [],
};

let theme = 'dark';
let sidebarHidden = false;
let projectFilter = '';
let archivedOpen = false;
let archivedRenderLimit = ARCHIVED_INITIAL_LIMIT;
let expandAllTools = false;

let activeView = null;
let hasInitializedView = false;
let selectedScope = 'all';

let activeRequestToken = 0;
let detailAbortController = null;
let historyAbortController = null;
let stream = null;
let streamState = 'idle';
let activeCursor = '';
let actorDetail = null;
let actorEvents = [];
let actorEventIndexById = new Map();
let businessDetail = null;
let businessTimeline = [];
let businessTimelineIndexById = new Map();
let detailLoading = false;
let needsDetail = false;
let detailRetryAt = 0;
let detailRetryDelay = RETRY_BASE_MS;
let noticeMessage = '';
let noticeRight = '';

let historyHasMore = false;
let historyNextCursor = null;
let historyLoading = false;
let historyError = '';
let loadedHistoryPages = 0;

let followingBottom = true;
let unreadCount = 0;
let programmaticScroll = false;
let inspectorOpen = false;
let cmdkOpen = false;
let cmdkQuery = '';
let cmdkIndex = 0;
let cachedCmdkCommands = null;

let streamRevision = 0;
let resolvedGatesRevision = 0;
let sidebarDataKey = null;
let sidebarSelectedKey = null;
let topbarRenderKey = null;
let scopeRenderKey = null;
let todoDockRenderKey = null;
let todoDockElapsedEl = null;
let todoDockStallPillEl = null;
let todoDockActiveStepMetaEls = [];
let streamRenderKey = null;
let activeSnapshotSig = null;
let toastTimer = null;

const livePlans = new Map();
const todoExpandedOverrides = new Map();

let liveFlushRafId = 0;
let pendingLiveActorEvents = [];
let pendingLiveBusinessEvents = [];
let streamItemsHostEl = null;
let historyBannerEl = null;
const liveNarrativeNodes = new Map();
const viewDetailCache = new Map();

const openToolKeys = new Set();
const closedToolKeys = new Set();
const inFlightActions = new Set();
const localResolvedGates = new Map();
const decisionDrafts = new Map();
const composerStates = new Map();
let renderedComposerKey = null;
const controlGateDrafts = new Map();
const lifecycleGateDrafts = new Map();

function hasClass(el, name) {
  if (!el) return false;
  if (el.classList && typeof el.classList.contains === 'function') {
    return el.classList.contains(name);
  }
  return (' ' + (el.className || '') + ' ').includes(' ' + name + ' ');
}

function setClass(el, name, enabled) {
  if (!el) return;
  if (el.classList && typeof el.classList.toggle === 'function') {
    el.classList.toggle(name, Boolean(enabled));
    return;
  }
  const parts = new Set((el.className || '').split(/\s+/).filter(Boolean));
  if (enabled) parts.add(name);
  else parts.delete(name);
  el.className = [...parts].join(' ');
}

function node(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined && text !== null) el.textContent = String(text);
  return el;
}

function pad2(n) {
  return n < 10 ? '0' + n : String(n);
}

function formatClock(value) {
  if (value === null || value === undefined) return '--:--:--';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '--:--:--';
  return pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
}

function formatClockHM(value) {
  if (value === null || value === undefined) return '';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  return pad2(d.getHours()) + ':' + pad2(d.getMinutes());
}

function formatExactTime(value) {
  if (value === null || value === undefined) return '时间未知';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '时间未知';
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + formatClock(value);
}

function formatDurationMs(ms) {
  if (ms === null || ms === undefined || ms < 0) return '未知';
  if (ms < 1000) return ms + 'ms';
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return (ms < 10000 ? (ms / 1000).toFixed(1) : String(sec)) + 's';
  const min = Math.floor(sec / 60);
  if (min < 60) return min + 'm' + (sec % 60 ? (sec % 60) + 's' : '');
  const hr = Math.floor(min / 60);
  return hr + 'h' + (min % 60) + 'm';
}

function relativeTime(value) {
  if (value === null || value === undefined) return '未知';
  const baseNow = snapshot ? snapshot.now + Math.max(0, Date.now() - snapshotReceivedAt) : Date.now();
  const diffSec = Math.max(0, Math.floor((baseNow - value) / 1000));
  if (diffSec < 10) return '刚刚';
  if (diffSec < 60) return diffSec + 's';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return diffMin + 'm';
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return diffHr + 'h';
  return Math.floor(diffHr / 24) + 'd';
}

function safeHttpUrl(url) {
  return typeof url === 'string' && /^https?:\/\//.test(url) ? url : null;
}

function makeIdempotencyKey(prefix) {
  try {
    if (typeof crypto !== 'undefined' && crypto && typeof crypto.randomUUID === 'function') {
      return prefix + '-' + crypto.randomUUID();
    }
  } catch {}
  return prefix + '-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
}

function showToast(message) {
  const el = $('toast');
  if (!el) return;
  el.textContent = message;
  setClass(el, 'show', true);
  if (toastTimer && typeof window !== 'undefined' && typeof window.clearTimeout === 'function') {
    window.clearTimeout(toastTimer);
  }
  if (typeof window !== 'undefined' && typeof window.setTimeout === 'function') {
    toastTimer = window.setTimeout(() => setClass(el, 'show', false), 2600);
  }
}

const BACKTICK = String.fromCharCode(96);
const INLINE_TOKEN_RE = new RegExp(
  BACKTICK + '([^' + BACKTICK + '\\r\\n]+)' + BACKTICK
  + '|\\[([^\\]\\r\\n]+)\\]\\(([^)\\s\\r\\n]+)\\)'
  + '|\\*\\*([^\\r\\n]+?)\\*\\*',
  'g',
);

function appendTextNode(parent, str) {
  if (!str) return;
  if (typeof document.createTextNode === 'function') parent.append(document.createTextNode(str));
  else parent.append(node('span', '', str));
}

function appendFormattedText(container, text) {
  const raw = String(text ?? '');
  if (!raw) {
    container.textContent = '';
    return;
  }
  INLINE_TOKEN_RE.lastIndex = 0;
  let match = INLINE_TOKEN_RE.exec(raw);
  if (!match) {
    container.textContent = raw;
    return;
  }
  const frag = document.createDocumentFragment();
  let lastIndex = 0;
  while (match) {
    if (match.index > lastIndex) {
      appendTextNode(frag, raw.slice(lastIndex, match.index));
    }
    if (match[1] !== undefined) {
      frag.append(node('code', '', match[1]));
    } else if (match[2] !== undefined && match[3] !== undefined) {
      const safe = safeHttpUrl(match[3]);
      if (safe) {
        const a = node('a', '', match[2]);
        a.href = safe;
        a.target = '_blank';
        a.rel = 'noreferrer';
        frag.append(a);
      } else {
        appendTextNode(frag, match[0]);
      }
    } else if (match[4] !== undefined) {
      frag.append(node('strong', '', match[4]));
    } else {
      appendTextNode(frag, match[0]);
    }
    lastIndex = match.index + match[0].length;
    match = INLINE_TOKEN_RE.exec(raw);
  }
  if (lastIndex < raw.length) {
    appendTextNode(frag, raw.slice(lastIndex));
  }
  container.replaceChildren(frag);
}

const THEME_ORDER = ['dark', 'graphite', 'light'];
const THEME_LABELS = {
  dark: '暖炭阅读',
  graphite: '柔雾石墨',
  light: '极简浅色',
};

function applyTheme(next) {
  theme = THEME_ORDER.includes(next) ? next : 'dark';
  const root = document.documentElement;
  if (root && typeof root.setAttribute === 'function') {
    root.setAttribute('data-theme', theme);
  }
  const btn = $('theme-btn');
  if (btn) {
    btn.title = '当前主题：' + THEME_LABELS[theme] + '（点击切换）';
  }
  try {
    if (typeof localStorage !== 'undefined' && localStorage && typeof localStorage.setItem === 'function') {
      localStorage.setItem(THEME_STORAGE_KEY, theme);
    }
  } catch {}
}

function initTheme() {
  let saved = null;
  try {
    if (typeof localStorage !== 'undefined' && localStorage && typeof localStorage.getItem === 'function') {
      saved = localStorage.getItem(THEME_STORAGE_KEY);
    }
  } catch {}
  applyTheme(THEME_ORDER.includes(saved) ? saved : 'dark');
}

function setTheme(next) {
  applyTheme(next);
  showToast('已切换为' + THEME_LABELS[theme] + '主题');
  if (cmdkOpen) renderCmdk();
}

function toggleTheme() {
  const nextIndex = (THEME_ORDER.indexOf(theme) + 1) % THEME_ORDER.length;
  setTheme(THEME_ORDER[nextIndex]);
}

let sidebarWidth = SIDEBAR_DEFAULT_WIDTH;

function clampSidebarWidth(raw) {
  const num = Number(raw);
  if (!Number.isFinite(num)) return SIDEBAR_DEFAULT_WIDTH;
  const viewportCap = typeof window !== 'undefined' && Number.isFinite(window.innerWidth) && window.innerWidth > 0
    ? Math.max(SIDEBAR_MIN_WIDTH, window.innerWidth - 360)
    : SIDEBAR_MAX_WIDTH;
  const maxWidth = Math.min(SIDEBAR_MAX_WIDTH, viewportCap);
  return Math.max(SIDEBAR_MIN_WIDTH, Math.min(maxWidth, Math.round(num)));
}

function applySidebarWidth(px, persist) {
  sidebarWidth = clampSidebarWidth(px);
  const root = document.documentElement;
  if (root && root.style) {
    if (typeof root.style.setProperty === 'function') {
      root.style.setProperty('--sb-width', sidebarWidth + 'px');
    } else {
      root.style['--sb-width'] = sidebarWidth + 'px';
    }
  }
  if (persist) {
    try {
      if (typeof localStorage !== 'undefined' && localStorage && typeof localStorage.setItem === 'function') {
        localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(sidebarWidth));
      }
    } catch {}
  }
}

function initSidebarWidth() {
  let saved = null;
  try {
    if (typeof localStorage !== 'undefined' && localStorage && typeof localStorage.getItem === 'function') {
      saved = localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY);
    }
  } catch {}
  applySidebarWidth(saved !== null && saved !== '' ? Number(saved) : SIDEBAR_DEFAULT_WIDTH, false);
}

function rebuildSnapshotIndex() {
  const taskById = new Map();
  const projectByIdMap = new Map();
  const businessByIdMap = new Map();
  const businessByWorkerId = new Map();
  if (snapshot) {
    for (const task of snapshot.tasks || []) taskById.set(task.id, task);
    for (const project of snapshot.projects || []) {
      projectByIdMap.set(project.id, project);
      for (const task of project.tasks || []) {
        if (!taskById.has(task.id)) taskById.set(task.id, task);
      }
    }
    for (const biz of snapshot.businessTasks || []) {
      businessByIdMap.set(biz.id, biz);
      for (const worker of biz.workers || []) {
        if (!businessByWorkerId.has(worker.id)) businessByWorkerId.set(worker.id, biz);
      }
    }
  }
  const tasks = [...taskById.values()];
  const unassociatedWorkers = snapshot
    ? (Array.isArray(snapshot.unassociatedWorkers)
      ? snapshot.unassociatedWorkers
      : tasks.filter(task => task.role !== 'coordinator' && !businessByWorkerId.has(task.id)))
    : [];
  snapshotIndex = {
    tasks,
    taskById,
    projectById: projectByIdMap,
    businessById: businessByIdMap,
    businessByWorkerId,
    unassociatedWorkers,
  };
  cachedCmdkCommands = null;
}

function allTasks() {
  return snapshotIndex.tasks;
}

function taskMap() {
  return snapshotIndex.taskById;
}

function projectsList() {
  return snapshot?.projects || [];
}

function projectById(id) {
  if (!id) return null;
  return snapshotIndex.projectById.get(id) || null;
}

function projectName(id) {
  return projectById(id)?.name || '未关联项目';
}

function businessTasksList() {
  return snapshot?.businessTasks || [];
}

function businessById(id) {
  if (!id) return null;
  return snapshotIndex.businessById.get(id) || null;
}

function businessForWorker(workerId) {
  if (!workerId) return null;
  return snapshotIndex.businessByWorkerId.get(workerId) || null;
}

function unassociatedWorkersList() {
  return snapshotIndex.unassociatedWorkers;
}

function isInteractive() {
  return Boolean(snapshot && snapshot.interactive === true);
}

function resolveWorkerNodeInfo(actor) {
  if (!actor) return null;
  if (actor.role === 'coordinator' || (actor.id && projectsList().some(p => p.coordinatorTaskId === actor.id))) {
    return null;
  }
  const rawThread = typeof actor.threadNode === 'string' ? actor.threadNode.trim() : '';
  const rawExec = typeof actor.execution?.node === 'string' ? actor.execution.node.trim() : '';
  let rawNode = 'local';
  let source = 'default';
  let sourceLabel = '默认本机';
  if (rawThread) {
    rawNode = rawThread;
    source = 'thread';
    sourceLabel = '实际会话';
  } else if (rawExec) {
    rawNode = rawExec;
    source = 'execution';
    sourceLabel = '计划节点';
  }
  const normalizedNode = rawNode.toLowerCase() === 'local' ? 'local' : rawNode;
  const isRemote = normalizedNode !== 'local';
  const label = isRemote ? normalizedNode : '本机';
  const hostLabel = isRemote ? '远端主机' : '本机';
  const backend = actor.threadBackend || actor.execution?.backend || '';
  const summary = isRemote
    ? (normalizedNode + ' (远端主机) · ' + sourceLabel)
    : ('本机 (local) · ' + sourceLabel);
  const tooltip = '运行节点：' + summary + (backend ? ' · ' + backend : '');
  return {
    node: normalizedNode,
    isRemote,
    label,
    source,
    sourceLabel,
    hostLabel,
    backend,
    summary,
    tooltip,
  };
}

function buildNodeBadge(nodeInfo, extraClass) {
  const cls = 'node-badge '
    + (nodeInfo.isRemote ? 'node-badge-remote' : 'node-badge-local')
    + (extraClass ? ' ' + extraClass : '');
  const el = node('span', cls, nodeInfo.label);
  el.title = nodeInfo.tooltip;
  el.dataset.node = nodeInfo.node;
  el.dataset.nodeKind = nodeInfo.isRemote ? 'remote' : 'local';
  el.dataset.nodeSource = nodeInfo.source;
  if (typeof el.setAttribute === 'function') {
    el.setAttribute('aria-label', nodeInfo.tooltip);
  }
  return el;
}

function resolveFullWorkerCard(worker, byId) {
  if (!worker) return null;
  const full = byId && worker.id ? byId.get(worker.id) : null;
  if (!full) return worker;
  const fullHasThreadNode = typeof full.threadNode === 'string' && full.threadNode.trim().length > 0;
  const workerHasThreadNode = typeof worker.threadNode === 'string' && worker.threadNode.trim().length > 0;
  const needThreadFallback = !fullHasThreadNode && workerHasThreadNode;
  const needExecFallback = !full.execution && Boolean(worker.execution);
  const needPlanFallback = Boolean(
    worker.currentPlan
    && (!full.currentPlan || (worker.currentPlan.updatedAt || 0) > (full.currentPlan.updatedAt || 0)),
  );
  if (!needThreadFallback && !needExecFallback && !needPlanFallback) return full;
  return {
    ...full,
    ...(needThreadFallback ? { threadNode: worker.threadNode } : {}),
    ...(needExecFallback ? { execution: worker.execution } : {}),
    ...(needPlanFallback ? { currentPlan: worker.currentPlan } : {}),
  };
}

function actorExecutionRouteLabel(actor) {
  if (!actor) return '';
  const backend = actor.execution?.backend || actor.threadBackend || '';
  if (!backend) return '';
  const nodeInfo = resolveWorkerNodeInfo(actor);
  let effectiveNode = nodeInfo ? nodeInfo.node : '';
  if (!effectiveNode) {
    const rawThread = typeof actor.threadNode === 'string' ? actor.threadNode.trim() : '';
    const rawExec = typeof actor.execution?.node === 'string' ? actor.execution.node.trim() : '';
    const raw = rawThread || rawExec || 'local';
    effectiveNode = raw.toLowerCase() === 'local' ? 'local' : raw;
  }
  return effectiveNode && effectiveNode !== 'local' ? backend + '@' + effectiveNode : backend;
}

function actorExecutionIdentityText(actor) {
  if (!actor) return '';
  const route = actorExecutionRouteLabel(actor);
  if (!route) return '';
  if (actor.execution) {
    const effort = actor.execution.reasoningEffort ? ' (' + actor.execution.reasoningEffort + ')' : '';
    return route + ' · ' + actor.execution.model + effort;
  }
  return route;
}

function businessShortCode(biz) {
  if (!biz) return 'task';
  const src = biz.source;
  if (src?.kind === 'issue') return '#' + src.number;
  if (src?.kind === 'coordinator-goal') return src.key + ' v' + src.version;
  const raw = String(biz.id || '');
  if (raw.startsWith('business:') && raw.length > 20) return 'biz:' + raw.slice(9, 17);
  return raw.length > 20 ? raw.slice(0, 16) + '…' : raw;
}

function shortActorId(actorId) {
  const raw = String(actorId || '').trim();
  if (!raw) return 'unknown';
  return raw.length > 10 ? raw.slice(0, 8) : raw;
}

function isCleanShortActorTitle(title) {
  const s = String(title || '').trim();
  if (!s || s.length > 24) return false;
  if (/Coordinate project\b|poteto-mode|https?:\/\/|##\s|AGENTS\.md|SKILL\.md/i.test(s)) return false;
  return true;
}

function actorDisplayName(actorId, rawTitle, contextWorkers) {
  const id = actorId || '';
  const byId = taskMap();
  const card = id ? byId.get(id) : null;
  const isCoord = card?.role === 'coordinator'
    || projectsList().some(p => p.coordinatorTaskId === id)
    || /^Coordinate project\b/i.test(String(rawTitle || '').trim());
  if (isCoord) return '项目协调者';

  const title = String(rawTitle || card?.title || '').trim();
  if (isCleanShortActorTitle(title)) return title;

  let workers = Array.isArray(contextWorkers) ? contextWorkers : null;
  if (!workers && activeView?.kind === 'business') {
    const biz = currentBusinessCard();
    workers = businessDetail?.workers || biz?.workers || null;
  }
  if (!workers && id) {
    const biz = businessForWorker(id);
    if (biz) workers = biz.workers || null;
  }
  const idx = workers && id ? workers.findIndex(w => w.id === id) : -1;
  if (idx >= 0) return 'Worker #' + (idx + 1) + ' · ' + shortActorId(id);
  if (id) return 'Worker · ' + shortActorId(id);
  return '执行者';
}

function businessSourceLabel(source) {
  if (!source) return '业务任务';
  if (source.kind === 'issue') return 'GitHub · ' + source.repository + '#' + source.number;
  if (source.kind === 'manual') return '原始请求 · ' + source.messageId;
  if (source.kind === 'received-goal') return '协作目标 · ' + source.inputId;
  return '协调者目标 · ' + source.key + ' v' + source.version;
}

function businessSourceText(source) {
  if (!source) return '';
  if (source.kind === 'issue') return source.title || '';
  return source.text || '';
}

function actorFormalCompletion(actor) {
  return actor?.formalCompletion || (actor?.lifecycle?.kind === 'completed' ? actor.lifecycle.outcome : 'open');
}

function isFormallyCompletedActor(actor) {
  const comp = actorFormalCompletion(actor);
  return comp === 'delivered' || comp === 'terminated';
}

function fallbackActorOperational(actor) {
  if (actor && actor.operational) return actor.operational;
  const requests = actor?.pendingRequests || actor?.requests || [];
  if (requests.length > 0) {
    const req = requests[0];
    const sub = req.kind === 'approval' ? '等待审批' : req.kind === 'permissions' ? '权限确认' : req.kind === 'question' ? '等待回答' : '待处理请求';
    return {
      status: 'attention',
      subLabel: sub,
      rank: 5,
      guidance: { kind: req.kind || 'unsupported', headline: '需人工介入 · ' + sub, prompt: req.prompt || '', destinations: [] },
    };
  }
  const openDecisions = (actor?.openDecisions || []).filter(d => !d.status || d.status === 'open');
  if (openDecisions.length > 0) {
    const count = openDecisions.length;
    return {
      status: 'attention',
      subLabel: count > 1 ? '待拍板 (' + count + ')' : '待你拍板',
      rank: 5,
      guidance: { kind: 'decision', headline: '需人工拍板 · ' + (openDecisions[0].title || '待决策'), prompt: openDecisions[0].summary || '', destinations: [] },
    };
  }
  const comp = actorFormalCompletion(actor);
  const isCompleted = comp === 'delivered' || comp === 'terminated';
  const reason = (actor?.reason || '').trim();
  if (!isCompleted && actor?.status === 'paused' && reason) {
    return {
      status: 'attention',
      subLabel: '等待人工处理',
      rank: 5,
      guidance: { kind: 'unsupported', headline: '需人工介入 · 等待人工处理', prompt: reason, destinations: [] },
    };
  }
  if ((actor?.uncertainBarrierCount || 0) > 0) {
    return {
      status: 'attention',
      subLabel: '投递屏障阻塞',
      rank: 5,
      guidance: { kind: 'uncertain_barrier', headline: '需人工介入 · 投递屏障阻塞', prompt: '存在未确认投递屏障', destinations: [] },
    };
  }
  if (!isCompleted && (actor?.status === 'failed' || actor?.executionStatus === 'failed')) {
    const attempts = actor?.recovery?.attempts || 0;
    const sub = attempts > 0 ? '已重试 ' + attempts + ' 次' : '执行异常';
    return {
      status: 'failed',
      subLabel: sub,
      rank: 4,
      guidance: { kind: 'failed', headline: '执行失败 · ' + sub, prompt: actor?.recovery?.lastError || reason || '执行异常', destinations: [] },
    };
  }
  if (actor?.status === 'running' || actor?.executionStatus === 'running') {
    return { status: 'running', subLabel: '推进中', rank: 3, guidance: null };
  }
  if (isCompleted) {
    return { status: 'completed', subLabel: comp === 'delivered' ? '已交付' : '已终止', rank: 1, guidance: null };
  }
  return { status: 'idle', subLabel: actor?.status === 'pending' ? '待启动' : '运行等待', rank: 2, guidance: null };
}

function businessRollup(biz) {
  if (biz && biz.rollup) return biz.rollup;
  const counts = { attention: 0, failed: 0, running: 0, idle: 0, completed: 0 };
  let top = null;
  for (const w of biz?.workers || []) {
    const op = fallbackActorOperational(w);
    counts[op.status]++;
    if (!top || op.rank > top.rank) top = op;
  }
  if (biz?.lifecycle?.kind === 'historical') {
    return { status: 'completed', subLabel: biz.lifecycle.outcome === 'delivered' ? '已交付' : '已终止', rank: 1, counts, note: biz.lifecycle.summary || '' };
  }
  const openDecisions = (biz?.openDecisions || []).filter(d => !d.status || d.status === 'open');
  if (openDecisions.length > 0 && (!top || top.rank < 5)) {
    const count = openDecisions.length;
    return { status: 'attention', subLabel: count > 1 ? '待拍板 (' + count + ')' : '待你拍板', rank: 5, counts, note: '' };
  }
  if (!top) return { status: 'idle', subLabel: '待派发', rank: 2, counts, note: '尚未委派 Worker' };
  if (top.status === 'completed') return { status: 'idle', subLabel: '待验收归档', rank: 2, counts, note: '子 Worker 已完工，待协调者确认归档' };
  return { status: top.status, subLabel: top.subLabel, rank: top.rank, counts, note: '' };
}

function actorUrgentCount(actor) {
  if (!actor) return 0;
  const pending = (actor.pendingRequests || []).filter(r => r.kind === 'approval' || r.kind === 'permissions').length;
  const decisions = (actor.openDecisions || []).filter(d => !d.status || d.status === 'open').length;
  const barrier = (actor.uncertainBarrierCount || 0) > 0 ? 1 : 0;
  const isCompleted = isFormallyCompletedActor(actor);
  const failed = !barrier && !isCompleted && (actor.status === 'failed' || (actor.status === 'paused' && pending === 0 && decisions === 0 && Boolean((actor.reason || '').trim()))) ? 1 : 0;
  return pending + decisions + barrier + failed;
}

function businessUrgentCount(biz, byId) {
  if (!biz || biz.lifecycle?.kind === 'historical') return 0;
  let total = (biz.openDecisions || []).filter(d => !d.status || d.status === 'open').length;
  for (const row of biz.workers || []) {
    total += actorUrgentCount(byId.get(row.id) || row);
  }
  return total;
}

function collectOpenDecisions() {
  const map = new Map();
  const add = list => {
    for (const d of list || []) {
      if (!d || (d.status && d.status !== 'open')) continue;
      if (!map.has(d.id)) map.set(d.id, d);
    }
  };
  add(snapshot?.decisions);
  for (const t of allTasks()) add(t.openDecisions);
  for (const b of businessTasksList()) add(b.openDecisions);
  return [...map.values()].filter(d => !projectFilter || d.projectId === projectFilter);
}

function countUniqueUrgentTotal() {
  const byId = taskMap();
  const seenDecisionIds = new Set();
  let total = 0;

  const countNonDecisionActorUrgent = actor => {
    if (!actor) return 0;
    const pending = (actor.pendingRequests || []).filter(r => r.kind === 'approval' || r.kind === 'permissions').length;
    const decisions = (actor.openDecisions || []).filter(d => !d.status || d.status === 'open');
    for (const d of decisions) seenDecisionIds.add(d.id);
    const barrier = (actor.uncertainBarrierCount || 0) > 0 ? 1 : 0;
    const isCompleted = isFormallyCompletedActor(actor);
    const failed = !barrier && !isCompleted && (actor.status === 'failed' || (actor.status === 'paused' && pending === 0 && decisions.length === 0 && Boolean((actor.reason || '').trim()))) ? 1 : 0;
    return pending + barrier + failed;
  };

  for (const biz of businessTasksList()) {
    if (projectFilter && biz.projectId !== projectFilter) continue;
    if (biz.lifecycle?.kind === 'historical') continue;
    for (const d of (biz.openDecisions || []).filter(x => !x.status || x.status === 'open')) {
      seenDecisionIds.add(d.id);
    }
    for (const row of biz.workers || []) {
      total += countNonDecisionActorUrgent(byId.get(row.id) || row);
    }
  }
  for (const worker of unassociatedWorkersList()) {
    if (projectFilter && worker.projectId !== projectFilter) continue;
    total += countNonDecisionActorUrgent(worker);
  }
  for (const project of projectsList()) {
    if (projectFilter && project.id !== projectFilter) continue;
    total += countNonDecisionActorUrgent(byId.get(project.coordinatorTaskId));
  }
  for (const d of collectOpenDecisions()) {
    seenDecisionIds.add(d.id);
  }
  return total + seenDecisionIds.size;
}

function listUrgentTargets() {
  const byId = taskMap();
  const targets = [];
  for (const biz of businessTasksList()) {
    if (projectFilter && biz.projectId !== projectFilter) continue;
    const count = businessUrgentCount(biz, byId);
    if (count > 0) {
      targets.push({ kind: 'business', id: biz.id, count, label: biz.title });
    }
  }
  for (const worker of unassociatedWorkersList()) {
    if (projectFilter && worker.projectId !== projectFilter) continue;
    const count = actorUrgentCount(worker);
    if (count > 0) {
      targets.push({ kind: 'task', id: worker.id, count, label: worker.title });
    }
  }
  for (const project of projectsList()) {
    if (projectFilter && project.id !== projectFilter) continue;
    const coord = byId.get(project.coordinatorTaskId);
    const openProjDecisions = (snapshot?.decisions || []).filter(d => d.projectId === project.id && d.status === 'open');
    const count = Math.max(actorUrgentCount(coord), openProjDecisions.length);
    if (count > 0) {
      targets.push({ kind: 'coordinator', id: project.id, taskId: project.coordinatorTaskId, count, label: project.name + ' 协调者' });
    }
  }
  return targets;
}

function activeActorId() {
  if (!activeView) return null;
  if (activeView.kind === 'coordinator' || activeView.kind === 'task') return activeView.taskId;
  return null;
}

function currentActorCard() {
  const id = activeActorId();
  if (!id) return null;
  return taskMap().get(id) || actorDetail?.task || null;
}

function currentBusinessCard() {
  if (!activeView || activeView.kind !== 'business') return null;
  return businessById(activeView.businessTaskId) || businessDetail?.businessTask || null;
}

function inferEventType(ev) {
  if (ev.type) return ev.type;
  if (ev.kind === 'tool_start' || ev.kind === 'tool_end') return 'TOOL_CALL';
  if (ev.kind === 'agent_message') return ev.label === '最终回答' ? 'OUTPUT' : 'NARRATIVE';
  if (ev.kind === 'agent_delta' || ev.kind === 'agent_start') return 'NARRATIVE';
  if (ev.kind === 'error') return (ev.label || '').includes('重试') ? 'RETRY' : 'BLOCKER';
  if (ev.kind === 'turn_status' && /wait|pending|idle|等待|阻塞/i.test(ev.text || '')) return 'WAITING';
  return 'PHASE';
}

function normalizeActorEvent(raw) {
  const id = raw.id || ('event:' + (raw.key || (raw.seq + ':' + (raw.createdAt ?? ''))));
  return {
    id,
    key: raw.key || id,
    seq: typeof raw.seq === 'number' ? raw.seq : 0,
    taskId: raw.taskId || activeActorId() || '',
    threadId: raw.threadId ?? null,
    turnId: raw.turnId ?? null,
    itemId: raw.itemId ?? null,
    kind: raw.kind || (raw.type === 'TOOL_CALL' ? 'tool_end' : 'agent_message'),
    type: inferEventType(raw),
    label: raw.label || (raw.kind === 'tool_start' ? '工具调用' : 'Agent'),
    text: String(raw.text ?? ''),
    createdAt: raw.createdAt ?? null,
  };
}

function computeSnapshotTargetSignature() {
  if (!snapshot || !activeView) return null;
  const byId = taskMap();
  if (activeView.kind === 'business') {
    const biz = businessById(activeView.businessTaskId);
    if (!biz) return null;
    const coord = byId.get(biz.owner?.taskId);
    const workerSigs = (biz.workers || []).map(row => {
      const full = resolveFullWorkerCard(row, byId);
      const reqIds = (full.pendingRequests || []).map(r => r.id).join(',');
      const planSig = full.currentPlan ? [full.currentPlan.turnId || '', full.currentPlan.updatedAt || 0, full.currentPlan.completedCount, full.currentPlan.totalCount, full.currentPlan.stalled ? 1 : 0].join('/') : '';
      return [row.id, full.status, full.executionStatus, full.formalCompletion || full.lifecycle?.kind || '', reqIds, full.uncertainBarrierCount || 0, full.threadNode || '', full.execution?.node || '', planSig, full.updatedAt || 0].join(':');
    });
    const coordReqs = (coord?.pendingRequests || []).map(r => r.id).join(',');
    const bizDecisions = (biz.openDecisions || []).map(d => d.id + ':' + d.updatedAt).join(',');
    return JSON.stringify([biz.id, biz.version, biz.lifecycle?.kind, biz.lifecycle?.outcome || '', biz.updatedAt, coord?.status || '', coordReqs, coord?.uncertainBarrierCount || 0, bizDecisions, workerSigs]);
  }
  const actor = byId.get(activeView.taskId);
  if (!actor) return null;
  const reqIds = (actor.pendingRequests || []).map(r => r.id).join(',');
  const decisionSig = (actor.openDecisions || []).map(d => d.id + ':' + d.updatedAt).join(',');
  const projDecisionSig = activeView.kind === 'coordinator'
    ? (snapshot.decisions || []).filter(d => d.projectId === activeView.projectId).map(d => d.id + ':' + d.updatedAt).join(',')
    : '';
  const planSig = actor.currentPlan ? [actor.currentPlan.turnId || '', actor.currentPlan.updatedAt || 0, actor.currentPlan.completedCount, actor.currentPlan.totalCount, actor.currentPlan.stalled ? 1 : 0].join('/') : '';
  return JSON.stringify([actor.id, actor.threadId || '', actor.threadNode || '', actor.execution?.node || '', actor.status, actor.executionStatus, reqIds, decisionSig, projDecisionSig, actor.uncertainBarrierCount || 0, planSig, actor.updatedAt || 0]);
}

function renderNotice() {
  const bar = $('notice-bar');
  const textEl = $('notice-text');
  const rightEl = $('notice-right');
  if (!bar) return;

  let msg = '';
  let right = '';
  if (snapshotStale) {
    msg = noticeMessage || (snapshot ? '快照拉取失败 · 以下显示最后已知状态' : '无法连接控制平面 · 尚无可用记录');
    right = activeCursor ? '游标 ' + activeCursor : '';
  } else if (noticeMessage) {
    msg = noticeMessage;
    right = noticeRight || (activeCursor ? 'Last-Event-ID: ' + activeCursor : '');
  }

  bar.hidden = !msg;
  if (textEl) textEl.textContent = msg;
  if (rightEl) rightEl.textContent = right;
}

function renderConnection() {
  const dot = $('connection-dot');
  const text = $('connection-text');
  const modeBadge = $('mode-badge');
  const live = stream && stream.readyState === EventSource.OPEN;
  const hasStreamTarget = Boolean(activeView);
  const ok = !snapshotStale && (!hasStreamTarget || live);

  if (dot) {
    dot.className = 'dot ' + (ok ? 'running pulse' : 'attention');
  }
  if (text) {
    if (snapshotStale) {
      text.textContent = '数据不可用 · 最后已知状态';
    } else if (!hasStreamTarget) {
      text.textContent = snapshot ? '已连接' : '连接中';
    } else if (live) {
      text.textContent = '实时连接已建立';
    } else if (streamState === 'reconnecting' || stream) {
      text.textContent = '正在重连';
    } else {
      text.textContent = '正在重新读取';
    }
  }
  if (modeBadge) {
    const interactive = isInteractive();
    modeBadge.textContent = interactive ? '交互就绪' : '只读模式';
    modeBadge.className = 'mode-badge ' + (interactive ? 'interactive' : 'readonly');
  }
}

function renderRuntime() {
  if (!snapshot) return;
  const runtime = snapshot.runtime;
  const now = snapshot.now + Math.max(0, Date.now() - snapshotReceivedAt);
  const age = runtime ? Math.max(0, now - runtime.lastSeenAt) : null;
  const alive = Boolean(runtime && runtime.status === 'running' && age < Math.max(15000, runtime.intervalMs * 3));
  const statusEl = $('runtime-status');
  if (statusEl) {
    const base = alive
      ? '服务心跳正常'
      : runtime?.status === 'running'
        ? '服务心跳已过期'
        : runtime
          ? '服务已停止'
          : '服务心跳未知';
    statusEl.textContent = snapshotStale ? base + ' · 最后已知' : base;
  }
}

function syncProjectFilterOptions() {
  const select = $('project-filter');
  const brandProj = $('brand-proj');
  if (!snapshot) return;
  const projects = projectsList();

  if (select) {
    const existingValues = Array.from(select.childNodes || [])
      .filter(opt => opt && typeof opt.value === 'string')
      .map(opt => opt.value);
    const nextValues = ['', ...projects.map(p => p.id)];
    const same = existingValues.length === nextValues.length && existingValues.every((v, i) => v === nextValues[i]);
    if (!same) {
      const frag = document.createDocumentFragment();
      const allOpt = node('option', '', projects.length > 1 ? '全部项目 (' + projects.length + ')' : '全部项目');
      allOpt.value = '';
      frag.append(allOpt);
      for (const project of projects) {
        const opt = node('option', '', project.name);
        opt.value = project.id;
        frag.append(opt);
      }
      select.replaceChildren(frag);
    }
    if (projectFilter && !projects.some(p => p.id === projectFilter)) {
      projectFilter = '';
    }
    select.value = projectFilter;
    select.hidden = projects.length <= 1;
  }

  if (brandProj) {
    if (projects.length === 1) {
      brandProj.hidden = false;
      brandProj.textContent = '/ ' + projects[0].name;
    } else {
      brandProj.hidden = true;
      brandProj.textContent = '';
    }
  }
}

function currentLiveNowMs() {
  if (!snapshot) return Date.now();
  const base = typeof snapshot.now === 'number' && Number.isFinite(snapshot.now) ? snapshot.now : Date.now();
  const elapsed = snapshotReceivedAt > 0 ? Math.max(0, Date.now() - snapshotReceivedAt) : 0;
  return base + elapsed;
}

function formatStallMinutes(ms) {
  const safeMs = Math.max(0, Math.floor(ms || 0));
  if (safeMs < 60000) return Math.max(1, Math.floor(safeMs / 1000)) + 's';
  const mins = Math.floor(safeMs / 60000);
  if (mins < 60) return mins + 'm';
  const hours = Math.floor(mins / 60);
  const rem = mins % 60;
  return rem > 0 ? (hours + 'h' + rem + 'm') : (hours + 'h');
}

function buildStallTooltip(raw, durText) {
  const levelText = raw.level === 'hard_warn' ? '严重卡顿' : raw.level === 'interrupted' ? '超时已中断' : '疑似卡顿';
  const parts = ['Watchdog · ' + levelText];
  if (raw.kind === 'stuck_tool' && raw.stuckTool) {
    const cmd = raw.stuckTool.text ? ('：' + raw.stuckTool.text) : '';
    parts.push('未结束工具「' + raw.stuckTool.label + '」' + cmd + '（已持续 ' + durText + '）');
  } else {
    parts.push('持续无进展 ' + durText);
  }
  if (raw.lastActivityAt) parts.push('最近活动 ' + formatClock(raw.lastActivityAt));
  if (raw.detail || raw.message) parts.push(raw.detail || raw.message);
  return parts.join(' · ');
}

function resolveActorStall(actor, nowMs) {
  if (!actor) return null;
  const raw = actor.operational?.stall || actor.watchdog || null;
  if (!raw || !raw.level) return null;
  const isActiveWarn = raw.level === 'warn' || raw.level === 'hard_warn';
  const isHard = raw.level === 'hard_warn';
  const baseIdle = typeof raw.idleMs === 'number' && Number.isFinite(raw.idleMs) ? raw.idleMs : 0;
  const liveIdleMs = isActiveWarn && typeof raw.sinceAt === 'number' && Number.isFinite(raw.sinceAt)
    ? Math.max(baseIdle, Math.max(0, nowMs - raw.sinceAt))
    : baseIdle;
  const dur = formatStallMinutes(liveIdleMs);
  const label = raw.level === 'interrupted'
    ? '超时已中断'
    : (isHard ? '严重卡顿' : '疑似卡顿') + ' · ' + dur;
  return {
    level: raw.level,
    kind: raw.kind || 'inactivity',
    isActiveWarn,
    isHard,
    sinceAt: raw.sinceAt || 0,
    lastActivityAt: raw.lastActivityAt || 0,
    idleMs: liveIdleMs,
    durationText: dur,
    label,
    detail: raw.detail || raw.message || '',
    tooltip: buildStallTooltip(raw, dur),
    stuckTool: raw.stuckTool || null,
    interruptedAt: raw.interruptedAt || null,
  };
}

function stallRank(stall) {
  if (!stall) return 0;
  if (stall.level === 'hard_warn') return 3;
  if (stall.level === 'warn') return 2;
  if (stall.level === 'interrupted') return 1;
  return 0;
}

function resolveBusinessStall(biz, byId, nowMs) {
  if (!biz) return null;
  let best = null;
  for (const w of biz.workers || []) {
    const full = resolveFullWorkerCard(w, byId);
    const candidate = resolveActorStall(full, nowMs);
    if (!candidate) continue;
    const cRank = stallRank(candidate);
    const bRank = stallRank(best);
    if (!best || cRank > bRank || (cRank === bRank && candidate.idleMs > best.idleMs)) {
      best = candidate;
    }
  }
  if (best) return best;
  const rollupStall = biz.rollup?.stall || null;
  return rollupStall ? resolveActorStall({ operational: { stall: rollupStall } }, nowMs) : null;
}

function stallSignature(stall) {
  if (!stall) return null;
  return [stall.level, stall.kind, stall.sinceAt, stall.label];
}

const PLAN_STEP_STATUSES = new Set(['pending', 'in_progress', 'done', 'skipped', 'failed']);

function parseLivePlanEvent(rawEvent) {
  if (!rawEvent || typeof rawEvent.text !== 'string') return null;
  let parsed = null;
  try {
    parsed = JSON.parse(rawEvent.text);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.steps) || parsed.steps.length === 0) return null;
  const steps = [];
  let completedCount = 0;
  let inProgressCount = 0;
  let pendingCount = 0;
  let skippedCount = 0;
  let failedCount = 0;
  let currentStepIndex = null;
  const updatedAt = typeof parsed.updatedAt === 'number' && Number.isFinite(parsed.updatedAt)
    ? Math.trunc(parsed.updatedAt)
    : (typeof rawEvent.createdAt === 'number' && Number.isFinite(rawEvent.createdAt) ? Math.trunc(rawEvent.createdAt) : Date.now());
  for (let idx = 0; idx < parsed.steps.length; idx++) {
    const rawStep = parsed.steps[idx];
    if (!rawStep || typeof rawStep !== 'object' || typeof rawStep.title !== 'string' || !rawStep.title.trim()) continue;
    const status = PLAN_STEP_STATUSES.has(rawStep.status) ? rawStep.status : 'pending';
    const startedAt = typeof rawStep.startedAt === 'number' && Number.isFinite(rawStep.startedAt) ? Math.trunc(rawStep.startedAt) : null;
    const stepUpdatedAt = typeof rawStep.updatedAt === 'number' && Number.isFinite(rawStep.updatedAt) ? Math.trunc(rawStep.updatedAt) : null;
    const stepIndex = steps.length;
    steps.push({ title: rawStep.title, status, startedAt, updatedAt: stepUpdatedAt });
    if (status === 'done') completedCount++;
    else if (status === 'in_progress') {
      inProgressCount++;
      if (currentStepIndex === null) currentStepIndex = stepIndex;
    } else if (status === 'pending') pendingCount++;
    else if (status === 'skipped') skippedCount++;
    else if (status === 'failed') failedCount++;
  }
  if (steps.length === 0) return null;
  const totalCount = steps.length;
  const currentStep = currentStepIndex !== null ? steps[currentStepIndex] : null;
  const isAllCompleted = totalCount > 0 && pendingCount === 0 && inProgressCount === 0 && failedCount === 0;
  const hasActiveStep = currentStepIndex !== null;
  const threadId = typeof rawEvent.threadId === 'string' ? rawEvent.threadId : '';
  const turnId = rawEvent.turnId ?? null;
  return {
    threadId,
    turnId,
    plan: {
      threadId,
      turnId,
      explanation: typeof parsed.explanation === 'string' ? parsed.explanation : null,
      steps,
      totalCount,
      completedCount,
      inProgressCount,
      pendingCount,
      skippedCount,
      failedCount,
      currentStepIndex,
      currentStepTitle: currentStep ? currentStep.title : null,
      currentStepStartedAt: currentStep ? (currentStep.startedAt ?? updatedAt) : null,
      updatedAt,
      isAllCompleted,
      hasActiveStep,
      stalled: false,
      stallLevel: null,
      stallLabel: null,
      stallDetail: null,
    },
  };
}

function resolveActorPlan(actor, nowMs) {
  if (!actor) return null;
  const persisted = actor.currentPlan && Array.isArray(actor.currentPlan.steps) && actor.currentPlan.steps.length > 0
    ? actor.currentPlan
    : null;
  const liveEntry = actor.id ? livePlans.get(actor.id) : null;
  const actorThread = actor.threadId || persisted?.threadId || null;
  const liveValid = Boolean(
    liveEntry
    && liveEntry.plan
    && (!actorThread || !liveEntry.threadId || liveEntry.threadId === actorThread),
  );
  let chosen = persisted;
  if (liveValid) {
    if (!persisted) {
      chosen = liveEntry.plan;
    } else if (!persisted.threadId || !liveEntry.threadId || persisted.threadId === liveEntry.threadId) {
      const liveTs = typeof liveEntry.plan.updatedAt === 'number' ? liveEntry.plan.updatedAt : 0;
      const persistedTs = typeof persisted.updatedAt === 'number' ? persisted.updatedAt : 0;
      if (liveTs > persistedTs) {
        chosen = liveEntry.plan;
      } else if (liveTs === persistedTs) {
        const sameTurn = (liveEntry.turnId ?? null) === (persisted.turnId ?? null);
        if (sameTurn) {
          const liveStepsKey = (liveEntry.plan.steps || []).map(s => s.status + ':' + s.title).join('|');
          const persistedStepsKey = (persisted.steps || []).map(s => s.status + ':' + s.title).join('|');
          chosen = liveStepsKey !== persistedStepsKey ? liveEntry.plan : persisted;
        } else {
          const persistedMatchesCurrentTurn = Boolean(actor.turnId && persisted.turnId === actor.turnId);
          const liveMatchesCurrentTurn = Boolean(actor.turnId && liveEntry.turnId === actor.turnId);
          if (liveMatchesCurrentTurn && !persistedMatchesCurrentTurn) {
            chosen = liveEntry.plan;
          } else {
            chosen = persisted;
          }
        }
      }
    }
  }
  if (!chosen || !Array.isArray(chosen.steps) || chosen.steps.length === 0) return null;
  const op = fallbackActorOperational(actor);
  const actorStall = resolveActorStall(actor, nowMs);
  const matchesTurn = !actor.turnId || !chosen.turnId || chosen.turnId === actor.turnId;
  const hasActiveStep = Boolean(chosen.hasActiveStep || chosen.currentStepIndex !== null);
  const isAllCompleted = Boolean(chosen.isAllCompleted);
  const liveStallActive = Boolean(
    op.status === 'running'
    && actorStall?.isActiveWarn
    && matchesTurn
    && (hasActiveStep || !isAllCompleted),
  );
  let effectiveStall = null;
  if (liveStallActive) {
    effectiveStall = {
      level: actorStall.level,
      isHard: actorStall.isHard,
      label: actorStall.label,
      detail: actorStall.detail,
      tooltip: actorStall.tooltip,
    };
  } else if (chosen.stalled && op.status === 'running' && matchesTurn && (hasActiveStep || !isAllCompleted)) {
    const level = chosen.stallLevel || 'warn';
    const label = chosen.stallLabel || (level === 'hard_warn' ? '严重卡顿' : '疑似卡顿');
    effectiveStall = {
      level,
      isHard: level === 'hard_warn',
      label,
      detail: chosen.stallDetail || '',
      tooltip: chosen.stallDetail || label,
    };
  }
  return {
    ...chosen,
    hasActiveStep,
    isAllCompleted,
    stalled: Boolean(effectiveStall),
    stallLevel: effectiveStall ? effectiveStall.level : null,
    stallLabel: effectiveStall ? effectiveStall.label : null,
    stallDetail: effectiveStall ? effectiveStall.detail : null,
    effectiveStall,
  };
}

function planSignature(plan, stall, includeStallLabel) {
  if (!plan) return null;
  const st = stall !== undefined ? stall : (plan.effectiveStall || null);
  return [
    plan.threadId || '',
    plan.turnId || '',
    plan.updatedAt || 0,
    plan.completedCount,
    plan.totalCount,
    plan.currentStepIndex,
    (plan.steps || []).map(s => s.status + ':' + s.title).join('|'),
    st ? (includeStallLabel ? (st.level + ':' + st.label) : (st.level + ':' + (st.isHard ? '1' : '0'))) : '',
  ];
}

function resolveSidebarPlanBadge(actor, nowMs) {
  if (!actor) return null;
  const op = fallbackActorOperational(actor);
  if (op.status === 'completed') return null;
  const plan = resolveActorPlan(actor, nowMs);
  if (!plan) return null;
  if (op.status !== 'running' && plan.isAllCompleted) return null;
  const text = plan.completedCount + '/' + plan.totalCount;
  const stalled = Boolean(plan.effectiveStall);
  const isHard = Boolean(plan.effectiveStall?.isHard);
  const parts = ['任务步骤 ' + text];
  if (plan.currentStepTitle) parts.push('当前：' + plan.currentStepTitle);
  else if (plan.isAllCompleted) parts.push('全部完成');
  if (plan.effectiveStall) parts.push(plan.effectiveStall.tooltip);
  return {
    text,
    stalled,
    isHard,
    title: parts.join(' · '),
  };
}

function pickBestPlannedWorker(workers, primaryWorker, nowMs, requireSidebarBadge) {
  let best = null;
  let bestRank = -1;
  let bestTs = -1;
  for (const w of workers) {
    const plan = resolveActorPlan(w, nowMs);
    if (!plan) continue;
    const op = fallbackActorOperational(w);
    if (requireSidebarBadge && !resolveSidebarPlanBadge(w, nowMs)) continue;
    const isRunning = op.status === 'running';
    const isIncompleteOpen = op.status !== 'completed' && !plan.isAllCompleted;
    const isPrimary = Boolean(primaryWorker && w.id === primaryWorker.id);
    let rank = 0;
    if (isRunning && plan.effectiveStall) rank = plan.effectiveStall.isHard ? 7 : 6;
    else if (isRunning && plan.hasActiveStep) rank = 5;
    else if (isRunning) rank = 4;
    else if (isIncompleteOpen && isPrimary) rank = 3;
    else if (isIncompleteOpen) rank = 2;
    else if (isPrimary) rank = 1;
    const ts = plan.updatedAt || w.updatedAt || 0;
    if (rank > bestRank || (rank === bestRank && ts > bestTs)) {
      best = { worker: w, plan };
      bestRank = rank;
      bestTs = ts;
    }
  }
  return best;
}

function resolveBusinessSidebarPlanBadge(biz, byId, nowMs) {
  if (!biz || biz.lifecycle?.kind === 'historical') return null;
  const fullWorkers = (biz.workers || []).map(w => resolveFullWorkerCard(w, byId)).filter(Boolean);
  if (fullWorkers.length === 0) return null;
  const primary = resolveBusinessPrimaryWorker(biz, byId);
  const best = pickBestPlannedWorker(fullWorkers, primary, nowMs, true);
  if (!best) return null;
  return resolveSidebarPlanBadge(best.worker, nowMs);
}

function resolveTodoDockTarget(nowMs) {
  if (!activeView) return null;
  if (activeView.kind === 'coordinator' || activeView.kind === 'task') {
    const actor = currentActorCard();
    const plan = resolveActorPlan(actor, nowMs);
    if (!actor || !plan) return null;
    return { actor, ownerLabel: '', plan };
  }
  if (activeView.kind === 'business') {
    const byId = taskMap();
    const biz = currentBusinessCard();
    if (!biz) return null;
    const workers = (businessDetail?.workers || biz.workers || [])
      .map(w => resolveFullWorkerCard(w, byId))
      .filter(Boolean);
    if (selectedScope === 'coordinator') {
      const coord = businessDetail?.coordinator || (biz.owner?.taskId ? byId.get(biz.owner.taskId) : null);
      const plan = resolveActorPlan(coord, nowMs);
      if (!coord || !plan) return null;
      return { actor: coord, ownerLabel: '协调者', plan };
    }
    if (selectedScope !== 'all') {
      const target = workers.find(w => w.id === selectedScope) || byId.get(selectedScope) || null;
      const fullTarget = resolveFullWorkerCard(target, byId);
      const plan = resolveActorPlan(fullTarget, nowMs);
      if (!fullTarget || !plan) return null;
      const ownerLabel = workers.length > 1 ? actorDisplayName(fullTarget.id, fullTarget.title, workers) : '';
      return { actor: fullTarget, ownerLabel, plan };
    }
    const primary = resolveBusinessPrimaryWorker(biz, byId);
    const best = pickBestPlannedWorker(workers, primary, nowMs);
    if (!best) return null;
    const ownerLabel = workers.length > 1 ? actorDisplayName(best.worker.id, best.worker.title, workers) : '';
    return { actor: best.worker, ownerLabel, plan: best.plan };
  }
  return null;
}

const TODO_STEP_ICONS = {
  done: '✓',
  in_progress: '●',
  pending: '○',
  skipped: '⊘',
  failed: '✕',
};

function clearTodoDockDomRefs() {
  todoDockElapsedEl = null;
  todoDockStallPillEl = null;
  todoDockActiveStepMetaEls = [];
}

function patchTodoDockLiveTextInPlace(nowMs, plan, effectiveStall) {
  const activeElapsed = plan.hasActiveStep && typeof plan.currentStepStartedAt === 'number'
    ? formatDurationMs(Math.max(0, nowMs - plan.currentStepStartedAt))
    : '';
  if (todoDockElapsedEl) {
    todoDockElapsedEl.textContent = activeElapsed;
  }
  if (todoDockStallPillEl && effectiveStall) {
    todoDockStallPillEl.textContent = effectiveStall.label;
    todoDockStallPillEl.title = effectiveStall.tooltip;
  }
  for (const entry of todoDockActiveStepMetaEls) {
    const stepElapsed = typeof entry.startedAt === 'number'
      ? formatDurationMs(Math.max(0, nowMs - entry.startedAt))
      : '';
    const metaParts = [];
    if (stepElapsed) metaParts.push(stepElapsed);
    if (entry.isStalled && effectiveStall) metaParts.push(effectiveStall.label);
    entry.el.textContent = metaParts.join(' · ');
    if (entry.isStalled && effectiveStall) entry.el.title = effectiveStall.tooltip;
  }
}

function renderTodoDock(force) {
  const dock = $('todo-dock');
  if (!dock) return;
  const nowMs = currentLiveNowMs();
  const target = resolveTodoDockTarget(nowMs);
  if (!target || !target.plan) {
    dock.hidden = true;
    dock.replaceChildren();
    todoDockRenderKey = null;
    clearTodoDockDomRefs();
    return;
  }

  const plan = target.plan;
  const effectiveStall = plan.effectiveStall || null;
  const op = fallbackActorOperational(target.actor);
  const isRunning = op.status === 'running';
  const defaultExpanded = Boolean(isRunning && plan.hasActiveStep && !plan.isAllCompleted);
  const overrideKey = target.actor.id + ':' + (plan.threadId || '') + ':' + (plan.turnId || '') + ':' + (defaultExpanded ? 'open' : 'closed');
  const expanded = todoExpandedOverrides.has(overrideKey)
    ? Boolean(todoExpandedOverrides.get(overrideKey))
    : defaultExpanded;
  const activeElapsed = plan.hasActiveStep && typeof plan.currentStepStartedAt === 'number'
    ? formatDurationMs(Math.max(0, nowMs - plan.currentStepStartedAt))
    : '';

  const nextKey = JSON.stringify([
    target.actor.id,
    target.ownerLabel,
    expanded,
    isRunning,
    planSignature(plan, effectiveStall, false),
  ]);
  if (!force && nextKey === todoDockRenderKey && !dock.hidden) {
    patchTodoDockLiveTextInPlace(nowMs, plan, effectiveStall);
    return;
  }
  todoDockRenderKey = nextKey;
  clearTodoDockDomRefs();
  dock.hidden = false;

  const cardClasses = ['todo-card', expanded ? 'is-expanded' : 'is-collapsed'];
  if (effectiveStall) {
    cardClasses.push(effectiveStall.isHard ? 'is-stalled-hard' : 'is-stalled');
  } else if (plan.isAllCompleted) {
    cardClasses.push('is-done');
  }
  const card = node('div', cardClasses.join(' '));
  card.dataset.actorId = target.actor.id;

  const head = node('button', 'todo-head');
  head.type = 'button';
  if (typeof head.setAttribute === 'function') {
    head.setAttribute('aria-expanded', String(expanded));
  }
  head.addEventListener('click', () => {
    if (todoExpandedOverrides.size >= 200 && !todoExpandedOverrides.has(overrideKey)) {
      const oldestKey = todoExpandedOverrides.keys().next().value;
      if (oldestKey !== undefined) todoExpandedOverrides.delete(oldestKey);
    }
    todoExpandedOverrides.set(overrideKey, !expanded);
    renderTodoDock(true);
  });

  const headLeft = node('span', 'todo-head-left');
  const dotCls = effectiveStall
    ? ('dot running ' + (effectiveStall.isHard ? 'stalled-hard' : 'stalled'))
    : plan.isAllCompleted
      ? 'dot green'
      : isRunning
        ? 'dot running pulse'
        : 'dot idle';
  headLeft.append(node('span', dotCls));
  headLeft.append(node('span', 'todo-title', '任务步骤'));
  if (target.ownerLabel) {
    headLeft.append(node('span', 'todo-owner-tag', target.ownerLabel));
  }
  headLeft.append(node('span', 'todo-count tnum', plan.completedCount + '/' + plan.totalCount));

  const progress = node('progress', 'todo-progress');
  progress.max = plan.totalCount;
  progress.value = plan.completedCount;
  if (typeof progress.setAttribute === 'function') {
    progress.setAttribute('max', String(plan.totalCount));
    progress.setAttribute('value', String(plan.completedCount));
  }
  headLeft.append(progress);

  const summary = node('span', 'todo-active-summary');
  if (plan.hasActiveStep && plan.currentStepTitle) {
    summary.append(node('span', '', plan.currentStepTitle));
    if (activeElapsed) {
      const elapsedEl = node('span', 'todo-active-elapsed tnum', activeElapsed);
      todoDockElapsedEl = elapsedEl;
      summary.append(elapsedEl);
    }
    summary.title = plan.currentStepTitle;
  } else if (plan.isAllCompleted) {
    summary.textContent = '全部完成';
  } else if (plan.failedCount > 0) {
    summary.textContent = plan.failedCount + ' 项失败';
  } else {
    summary.textContent = '待继续';
  }
  headLeft.append(summary);

  const headRight = node('span', 'todo-head-right');
  if (effectiveStall) {
    const pill = node('span', 'todo-stall-pill' + (effectiveStall.isHard ? ' hard' : ''), effectiveStall.label);
    pill.title = effectiveStall.tooltip;
    todoDockStallPillEl = pill;
    headRight.append(pill);
  }
  headRight.append(node('span', 'todo-chevron', expanded ? '▾' : '▸'));
  head.append(headLeft, headRight);
  card.append(head);

  if (expanded) {
    const list = node('ol', 'todo-list');
    for (let i = 0; i < plan.steps.length; i++) {
      const step = plan.steps[i];
      const isStepStalled = Boolean(step.status === 'in_progress' && effectiveStall);
      const stepClasses = ['todo-step', 'status-' + step.status];
      if (isStepStalled) {
        stepClasses.push('todo-step-stalled');
        if (effectiveStall.isHard) stepClasses.push('todo-step-stalled-hard');
      }
      const li = node('li', stepClasses.join(' '));
      li.append(
        node('span', 'todo-step-icon', TODO_STEP_ICONS[step.status] || '○'),
        node('span', 'todo-step-title', step.title),
      );
      if (step.status === 'in_progress') {
        const stepStart = typeof step.startedAt === 'number' ? step.startedAt : plan.currentStepStartedAt;
        const stepElapsed = typeof stepStart === 'number' ? formatDurationMs(Math.max(0, nowMs - stepStart)) : '';
        const metaParts = [];
        if (stepElapsed) metaParts.push(stepElapsed);
        if (isStepStalled) metaParts.push(effectiveStall.label);
        if (metaParts.length > 0) {
          const metaEl = node('span', 'todo-step-meta tnum', metaParts.join(' · '));
          if (isStepStalled) metaEl.title = effectiveStall.tooltip;
          todoDockActiveStepMetaEls.push({ el: metaEl, startedAt: stepStart, isStalled: isStepStalled });
          li.append(metaEl);
        }
      } else if (step.status === 'failed') {
        li.append(node('span', 'todo-step-meta', '失败'));
      } else if (step.status === 'skipped') {
        li.append(node('span', 'todo-step-meta', '已跳过'));
      }
      list.append(li);
    }
    card.append(list);
  }

  dock.replaceChildren(card);
}

function buildSidebarNavRow(options) {
  const btn = node(
    'button',
    'nav-row'
      + (options.coord ? ' coord-entry' : '')
      + (options.selected ? ' selected' : ''),
  );
  btn.type = 'button';
  if (options.dataKey && options.dataVal) btn.dataset[options.dataKey] = options.dataVal;
  if (options.actorId) btn.dataset.selectActor = options.actorId;
  if (options.businessId) btn.dataset.selectBusiness = options.businessId;
  if (options.projectId) btn.dataset.projectId = options.projectId;

  const top = node('div', 'nav-row-top');
  const dotClass = String(options.dot || '');
  const isRunningDot = dotClass === 'running' || dotClass.startsWith('running ');
  const dot = node('span', 'dot ' + dotClass + (isRunningDot ? ' pulse' : ''));
  const title = node('span', 'nav-title', options.title);
  title.title = options.title;
  top.append(dot, title);
  if (options.nodeInfo) top.append(buildNodeBadge(options.nodeInfo));

  const meta = node('div', 'nav-meta');
  meta.append(node('span', 'nav-meta-left', options.metaLeft || ''));
  const rightCls = options.metaRightClass ? ('nav-meta-right ' + options.metaRightClass) : 'nav-meta-right';
  const right = node('span', rightCls, options.metaRight || '');
  if (options.metaRightTitle) right.title = options.metaRightTitle;
  if (options.planBadge) {
    const rightGroup = node('span', 'nav-meta-right-group');
    const badgeCls = 'nav-plan-badge tnum' + (options.planBadge.stalled ? (options.planBadge.isHard ? ' stalled-hard' : ' stalled') : '');
    const badge = node('span', badgeCls, options.planBadge.text);
    if (options.planBadge.title) badge.title = options.planBadge.title;
    rightGroup.append(badge, right);
    meta.append(rightGroup);
  } else {
    meta.append(right);
  }

  btn.append(top, meta);
  btn.addEventListener('click', options.onClick);
  return btn;
}

function resolveBusinessPrimaryWorker(biz, byId) {
  const bizWorkers = biz?.workers || [];
  if (bizWorkers.length === 0) return null;
  const fullWorkers = bizWorkers.map((w, idx) => ({ full: resolveFullWorkerCard(w, byId), idx }));
  if (fullWorkers.length === 1) return fullWorkers[0].full;

  const statusPriority = status => {
    if (status === 'running') return 5;
    if (status === 'attention') return 4;
    if (status === 'failed') return 3;
    if (status === 'idle') return 2;
    return 1;
  };

  let best = fullWorkers[0];
  let bestScore = null;
  for (const entry of fullWorkers) {
    const op = fallbackActorOperational(entry.full);
    const comp = actorFormalCompletion(entry.full);
    const openWeight = comp === 'open' ? 2 : comp === 'delivered' ? 1 : 0;
    const score = [
      statusPriority(op.status),
      openWeight,
      entry.full.updatedAt || 0,
      entry.idx,
    ];
    if (!bestScore) {
      best = entry;
      bestScore = score;
      continue;
    }
    for (let i = 0; i < score.length; i++) {
      if (score[i] !== bestScore[i]) {
        if (score[i] > bestScore[i]) {
          best = entry;
          bestScore = score;
        }
        break;
      }
    }
  }
  return best.full;
}

function resolveBusinessPrimaryWorkerNodeInfo(biz, byId) {
  const primary = resolveBusinessPrimaryWorker(biz, byId);
  return primary ? resolveWorkerNodeInfo(primary) : null;
}

function businessSidebarMetaLeft(biz) {
  const count = (biz?.workers || []).length;
  return count > 1 ? (businessShortCode(biz) + ' · ' + count + 'w') : businessShortCode(biz);
}

function standaloneWorkerMetaLeft(worker) {
  const route = actorExecutionRouteLabel(worker) || (worker.sourceLabel || 'worker');
  const issueMatch = /#(\d+)/.exec(String(worker.title || ''));
  return issueMatch ? ('#' + issueMatch[1] + ' · ' + route) : route;
}

function activeSidebarKey() {
  if (!activeView) return '';
  if (activeView.kind === 'coordinator') return 'coord:' + activeView.projectId;
  if (activeView.kind === 'business') return 'biz:' + activeView.businessTaskId;
  return 'actor:' + activeView.taskId;
}

function syncSidebarSelectionInPlace(container) {
  const nextSel = activeSidebarKey();
  if (sidebarSelectedKey === nextSel) return;
  sidebarSelectedKey = nextSel;
  if (!container || typeof container.querySelectorAll !== 'function') return;
  const rows = container.querySelectorAll('.nav-row');
  for (const row of rows) {
    let rowKey = '';
    if (row.dataset?.selectCoordinator) rowKey = 'coord:' + row.dataset.selectCoordinator;
    else if (row.dataset?.selectBusiness) rowKey = 'biz:' + row.dataset.selectBusiness;
    else if (row.dataset?.selectActor) rowKey = 'actor:' + row.dataset.selectActor;
    setClass(row, 'selected', rowKey === nextSel);
  }
}

function renderSidebar(force) {
  syncProjectFilterOptions();
  const container = $('sidebar-list');
  if (!container || !snapshot) return;

  const byId = taskMap();
  const nowMs = currentLiveNowMs();
  const projects = projectsList().filter(p => !projectFilter || p.id === projectFilter);
  const allBiz = businessTasksList().filter(b => !projectFilter || b.projectId === projectFilter);
  const unassoc = unassociatedWorkersList().filter(w => !projectFilter || w.projectId === projectFilter);

  const urgentBiz = [];
  const runningBiz = [];
  const idleBiz = [];
  const archivedBiz = [];

  for (const biz of allBiz) {
    const rollup = businessRollup(biz);
    if (biz.lifecycle?.kind === 'historical') {
      archivedBiz.push({ biz, rollup });
    } else if (rollup.status === 'attention' || rollup.status === 'failed' || businessUrgentCount(biz, byId) > 0) {
      urgentBiz.push({ biz, rollup });
    } else if (rollup.status === 'running') {
      runningBiz.push({ biz, rollup });
    } else {
      idleBiz.push({ biz, rollup });
    }
  }

  urgentBiz.sort((a, b) => (b.rollup.rank - a.rollup.rank) || ((b.biz.updatedAt || 0) - (a.biz.updatedAt || 0)));
  runningBiz.sort((a, b) => (b.biz.updatedAt || 0) - (a.biz.updatedAt || 0));
  idleBiz.sort((a, b) => (b.biz.updatedAt || 0) - (a.biz.updatedAt || 0));
  archivedBiz.sort((a, b) => (b.biz.updatedAt || 0) - (a.biz.updatedAt || 0));

  const activeUnassoc = [];
  const archivedUnassoc = [];
  for (const worker of unassoc) {
    const op = fallbackActorOperational(worker);
    if (op.status === 'completed' && actorUrgentCount(worker) === 0) {
      archivedUnassoc.push({ worker, op });
    } else {
      activeUnassoc.push({ worker, op });
    }
  }
  activeUnassoc.sort((a, b) => (b.op.rank - a.op.rank) || ((b.worker.updatedAt || 0) - (a.worker.updatedAt || 0)));
  archivedUnassoc.sort((a, b) => (b.worker.updatedAt || 0) - (a.worker.updatedAt || 0));

  const nextDataKey = JSON.stringify([
    projectFilter,
    archivedOpen,
    archivedOpen ? archivedRenderLimit : 0,
    snapshotStale,
    projects.map(p => {
      const c = byId.get(p.coordinatorTaskId);
      const op = fallbackActorOperational(c);
      const st = resolveActorStall(c, nowMs);
      const pb = resolveSidebarPlanBadge(c, nowMs);
      return [p.id, p.name, p.coordinatorTaskId, op.status, op.subLabel, actorUrgentCount(c), stallSignature(st), pb ? [pb.text, pb.stalled, pb.isHard] : null];
    }),
    [urgentBiz, runningBiz, idleBiz, archivedBiz].map(list => list.map(({ biz, rollup }) => {
      const pb = resolveBusinessSidebarPlanBadge(biz, byId, nowMs);
      return [
        biz.id, biz.title, biz.version, rollup.status, rollup.subLabel, (biz.workers || []).length, businessUrgentCount(biz, byId), (biz.openDecisions || []).length,
        stallSignature(resolveBusinessStall(biz, byId, nowMs)),
        pb ? [pb.text, pb.stalled, pb.isHard] : null,
        (biz.workers || []).map(w => {
          const full = resolveFullWorkerCard(w, byId);
          const op = fallbackActorOperational(full);
          const ni = resolveWorkerNodeInfo(full);
          const st = resolveActorStall(full, nowMs);
          return [full.id, full.title, op.status, op.subLabel, ni?.node || '', ni?.source || '', stallSignature(st)];
        }),
      ];
    })),
    unassoc.map(w => {
      const op = fallbackActorOperational(w);
      const ni = resolveWorkerNodeInfo(w);
      const st = resolveActorStall(w, nowMs);
      const pb = resolveSidebarPlanBadge(w, nowMs);
      return [w.id, w.title, op.status, op.subLabel, actorUrgentCount(w), ni?.node || '', ni?.source || '', stallSignature(st), pb ? [pb.text, pb.stalled, pb.isHard] : null];
    }),
  ]);

  if (!force && nextDataKey === sidebarDataKey) {
    syncSidebarSelectionInPlace(container);
    return;
  }
  sidebarDataKey = nextDataKey;
  sidebarSelectedKey = activeSidebarKey();

  const frag = document.createDocumentFragment();

  if (projects.length > 0) {
    for (const project of projects) {
      const coord = byId.get(project.coordinatorTaskId);
      const op = fallbackActorOperational(coord);
      const urgent = actorUrgentCount(coord);
      const coordStall = resolveActorStall(coord, nowMs);
      const coordWarn = Boolean(urgent === 0 && op.status === 'running' && coordStall?.isActiveWarn);
      const selected = activeView?.kind === 'coordinator' && activeView.projectId === project.id;
      const label = projects.length === 1 ? '项目协调者' : '项目协调者 · ' + project.name;
      frag.append(buildSidebarNavRow({
        coord: true,
        selected,
        dataKey: 'selectCoordinator',
        dataVal: project.id,
        actorId: project.coordinatorTaskId,
        projectId: project.id,
        dot: coordWarn ? ('running ' + (coordStall.isHard ? 'stalled-hard' : 'stalled')) : op.status,
        title: label,
        metaLeft: (coordWarn ? '推进中' : op.subLabel) + (snapshotStale ? ' · 最后已知' : ''),
        metaRight: urgent > 0
          ? urgent + ' 待处理'
          : coordWarn
            ? coordStall.label
            : (coord?.chatId ? '飞书同步' : '本地会话'),
        metaRightClass: urgent > 0
          ? 'nav-flag-warn'
          : coordWarn
            ? (coordStall.isHard ? 'nav-flag-stall-hard' : 'nav-flag-stall')
            : '',
        metaRightTitle: coordWarn ? coordStall.tooltip : '',
        planBadge: resolveSidebarPlanBadge(coord, nowMs),
        onClick: () => { void selectCoordinator(project.id); },
      }));
    }
    frag.append(node('div', 'sb-divider'));
  }

  const renderBizGroup = (groupId, titleText, items) => {
    if (!items.length) return;
    const section = node('div', 'sb-group');
    section.id = groupId;
    const head = node('div', 'sb-section');
    head.append(node('span', '', titleText), node('span', 'mono tnum', items.length));
    section.append(head);
    for (const { biz, rollup } of items) {
      const bizWorkers = biz.workers || [];
      const selected = activeView?.kind === 'business' && activeView.businessTaskId === biz.id;
      const urgent = businessUrgentCount(biz, byId);
      const bizDecisionCount = (biz.openDecisions || []).filter(d => !d.status || d.status === 'open').length;
      const runningWorkers = bizWorkers.filter(w => fallbackActorOperational(byId.get(w.id) || w).status === 'running').length;
      const bizStall = resolveBusinessStall(biz, byId, nowMs);
      let rightText = rollup.subLabel || relativeTime(biz.updatedAt);
      let rightClass = '';
      let rightTitle = '';
      let dotClass = rollup.status;
      if (rollup.status === 'failed') {
        rightText = '失败/阻塞';
        rightClass = 'nav-flag-err';
      } else if (urgent > 0) {
        rightText = bizDecisionCount > 0 && urgent === bizDecisionCount
          ? (bizDecisionCount > 1 ? '待拍板 (' + bizDecisionCount + ')' : '待你拍板')
          : urgent + ' 待处理';
        rightClass = 'nav-flag-warn';
      } else if (rollup.status === 'running') {
        if (bizStall?.isActiveWarn) {
          rightText = bizStall.label;
          rightClass = bizStall.isHard ? 'nav-flag-stall-hard' : 'nav-flag-stall';
          rightTitle = bizStall.tooltip;
          dotClass = 'running ' + (bizStall.isHard ? 'stalled-hard' : 'stalled');
        } else {
          rightText = runningWorkers > 1 ? (runningWorkers + ' 运行中') : '推进中';
          rightClass = 'nav-flag-ok';
        }
      } else if (rollup.subLabel === '待验收归档') {
        rightText = '待验收归档';
        rightClass = 'nav-flag-info';
      }
      section.append(buildSidebarNavRow({
        selected,
        businessId: biz.id,
        projectId: biz.projectId,
        dot: dotClass,
        title: biz.title,
        nodeInfo: resolveBusinessPrimaryWorkerNodeInfo(biz, byId),
        metaLeft: businessSidebarMetaLeft(biz),
        metaRight: rightText,
        metaRightClass: rightClass,
        metaRightTitle: rightTitle,
        planBadge: resolveBusinessSidebarPlanBadge(biz, byId, nowMs),
        onClick: () => { void selectBusinessTask(biz.id); },
      }));
    }
    frag.append(section);
  };

  renderBizGroup('nav-group-urgent', '需人工介入', urgentBiz);
  renderBizGroup('nav-group-running', '推进中', runningBiz);
  renderBizGroup('nav-group-idle', '待命', idleBiz);

  if (activeUnassoc.length > 0) {
    frag.append(node('div', 'sb-divider'));
    const section = node('div', 'sb-group');
    section.id = 'nav-group-unassociated';
    const head = node('div', 'sb-section');
    head.append(node('span', '', '独立执行者'), node('span', 'mono tnum', activeUnassoc.length));
    section.append(head);
    for (const { worker, op } of activeUnassoc) {
      const selected = activeView?.kind === 'task' && activeView.taskId === worker.id;
      const wStall = resolveActorStall(worker, nowMs);
      const isWarn = Boolean(op.status === 'running' && wStall?.isActiveWarn);
      section.append(buildSidebarNavRow({
        selected,
        actorId: worker.id,
        projectId: worker.projectId || '',
        dot: isWarn ? ('running ' + (wStall.isHard ? 'stalled-hard' : 'stalled')) : op.status,
        title: worker.title || worker.id,
        nodeInfo: resolveWorkerNodeInfo(worker),
        metaLeft: standaloneWorkerMetaLeft(worker),
        metaRight: isWarn ? wStall.label : op.subLabel,
        metaRightClass: op.status === 'failed'
          ? 'nav-flag-err'
          : op.status === 'attention'
            ? 'nav-flag-warn'
            : isWarn
              ? (wStall.isHard ? 'nav-flag-stall-hard' : 'nav-flag-stall')
              : op.status === 'running'
                ? 'nav-flag-ok'
                : '',
        metaRightTitle: isWarn ? wStall.tooltip : '',
        planBadge: resolveSidebarPlanBadge(worker, nowMs),
        onClick: () => { void selectTask(worker.id); },
      }));
    }
    frag.append(section);
  }

  const archivedCount = archivedBiz.length + archivedUnassoc.length;
  if (archivedCount > 0) {
    const archGroup = node('div', 'sb-group');
    archGroup.id = 'nav-group-archived';
    const toggleBtn = node('button', 'sb-section-toggle');
    toggleBtn.type = 'button';
    toggleBtn.id = 'toggle-archived';
    if (typeof toggleBtn.setAttribute === 'function') {
      toggleBtn.setAttribute('aria-expanded', String(archivedOpen));
    }
    toggleBtn.append(
      node('span', '', (archivedOpen ? '▾ ' : '▸ ') + '已归档'),
      node('span', 'mono tnum', archivedCount),
    );
    toggleBtn.addEventListener('click', () => {
      archivedOpen = !archivedOpen;
      if (!archivedOpen) archivedRenderLimit = ARCHIVED_INITIAL_LIMIT;
      renderSidebar(true);
    });
    archGroup.append(toggleBtn);
    if (archivedOpen) {
      const archivedEntries = [
        ...archivedBiz.map(({ biz, rollup }) => ({ kind: 'business', updatedAt: biz.updatedAt || 0, biz, rollup })),
        ...archivedUnassoc.map(({ worker, op }) => ({ kind: 'worker', updatedAt: worker.updatedAt || 0, worker, op })),
      ].sort((a, b) => b.updatedAt - a.updatedAt);
      const visibleArchived = archivedEntries.slice(0, archivedRenderLimit);
      const hasSelectedBeyondLimit = archivedEntries.length > archivedRenderLimit && activeView && (
        (activeView.kind === 'business' && !visibleArchived.some(e => e.kind === 'business' && e.biz.id === activeView.businessTaskId))
        || (activeView.kind === 'task' && !visibleArchived.some(e => e.kind === 'worker' && e.worker.id === activeView.taskId))
      );
      if (hasSelectedBeyondLimit) {
        const selectedEntry = archivedEntries.find(e =>
          (activeView.kind === 'business' && e.kind === 'business' && e.biz.id === activeView.businessTaskId)
          || (activeView.kind === 'task' && e.kind === 'worker' && e.worker.id === activeView.taskId),
        );
        if (selectedEntry) visibleArchived.push(selectedEntry);
      }
      for (const entry of visibleArchived) {
        if (entry.kind === 'business') {
          const { biz, rollup } = entry;
          const selected = activeView?.kind === 'business' && activeView.businessTaskId === biz.id;
          archGroup.append(buildSidebarNavRow({
            selected,
            businessId: biz.id,
            projectId: biz.projectId,
            dot: 'completed',
            title: biz.title,
            nodeInfo: resolveBusinessPrimaryWorkerNodeInfo(biz, byId),
            metaLeft: businessSidebarMetaLeft(biz),
            metaRight: rollup.subLabel || '已归档',
            onClick: () => { void selectBusinessTask(biz.id); },
          }));
        } else {
          const { worker, op } = entry;
          const selected = activeView?.kind === 'task' && activeView.taskId === worker.id;
          archGroup.append(buildSidebarNavRow({
            selected,
            actorId: worker.id,
            projectId: worker.projectId || '',
            dot: 'completed',
            title: worker.title || worker.id,
            nodeInfo: resolveWorkerNodeInfo(worker),
            metaLeft: standaloneWorkerMetaLeft(worker),
            metaRight: op.subLabel || '已归档',
            onClick: () => { void selectTask(worker.id); },
          }));
        }
      }
      const remainingArchived = archivedEntries.length - visibleArchived.length;
      if (remainingArchived > 0) {
        const moreBtn = node('button', 'sb-section-toggle');
        moreBtn.type = 'button';
        moreBtn.id = 'archived-load-more';
        moreBtn.append(
          node('span', '', '展开更多已归档'),
          node('span', 'mono tnum', '+' + remainingArchived),
        );
        moreBtn.addEventListener('click', () => {
          archivedRenderLimit += ARCHIVED_PAGE_STEP;
          renderSidebar(true);
        });
        archGroup.append(moreBtn);
      }
    }
    frag.append(archGroup);
  }

  if (projects.length === 0 && allBiz.length === 0 && unassoc.length === 0) {
    frag.append(node('div', 'sb-empty', '尚无已初始化项目或运行任务'));
  }

  container.replaceChildren(frag);
}

function renderTopbar(force) {
  const codeEl = $('tb-code');
  const titleEl = $('tb-title');
  const badgeEl = $('task-badge');
  const nodeBadgeEl = $('tb-node-badge');
  const urgentBtn = $('tb-urgent-btn');
  const toolsBtn = $('tb-tools-btn');

  let codeText = 'workbench';
  let titleText = 'Agent Loop';
  let badgeText = '';
  let badgeStatus = '';
  let badgeStallClass = '';
  let badgeTitle = '';
  let nodeInfo = null;
  const nowMs = currentLiveNowMs();

  if (activeView?.kind === 'coordinator') {
    const project = projectById(activeView.projectId);
    const actor = currentActorCard();
    const op = fallbackActorOperational(actor);
    const stall = resolveActorStall(actor, nowMs);
    codeText = 'coordinator';
    titleText = project ? ('项目协调者 · ' + project.name) : '项目协调者';
    badgeStatus = op.status;
    if (stall?.isActiveWarn && op.status === 'running') {
      badgeText = stall.label + (snapshotStale ? ' · 最后已知' : '');
      badgeStallClass = stall.isHard ? 'stalled-hard' : 'stalled';
      badgeTitle = stall.tooltip;
    } else if (stall?.level === 'interrupted' && op.status === 'idle') {
      badgeText = '超时已中断' + (snapshotStale ? ' · 最后已知' : '');
      badgeTitle = stall.tooltip;
    } else {
      badgeText = op.subLabel + (snapshotStale ? ' · 最后已知' : '');
    }
  } else if (activeView?.kind === 'business') {
    const biz = currentBusinessCard();
    if (biz) {
      const byId = taskMap();
      const rollup = businessRollup(biz);
      codeText = businessShortCode(biz);
      titleText = biz.title;
      badgeStatus = rollup.status;
      let focusStall = null;
      if (selectedScope && selectedScope !== 'all' && selectedScope !== 'coordinator') {
        const rawWorkers = businessDetail?.workers || biz.workers || [];
        const target = rawWorkers.find(w => w.id === selectedScope) || byId.get(selectedScope) || null;
        const fullTarget = resolveFullWorkerCard(target, byId);
        nodeInfo = resolveWorkerNodeInfo(fullTarget);
        const targetOp = fallbackActorOperational(fullTarget);
        focusStall = resolveActorStall(fullTarget, nowMs);
        badgeStatus = targetOp.status;
        if (focusStall?.isActiveWarn && targetOp.status === 'running') {
          badgeText = focusStall.label + (snapshotStale ? ' · 最后已知' : '');
          badgeStallClass = focusStall.isHard ? 'stalled-hard' : 'stalled';
          badgeTitle = focusStall.tooltip;
        } else if (focusStall?.level === 'interrupted' && targetOp.status === 'idle') {
          badgeText = '超时已中断' + (snapshotStale ? ' · 最后已知' : '');
          badgeTitle = focusStall.tooltip;
        } else {
          badgeText = targetOp.subLabel + (snapshotStale ? ' · 最后已知' : '');
        }
      } else {
        focusStall = resolveBusinessStall(biz, byId, nowMs);
        if (focusStall?.isActiveWarn && rollup.status === 'running') {
          badgeText = focusStall.label + (snapshotStale ? ' · 最后已知' : '');
          badgeStallClass = focusStall.isHard ? 'stalled-hard' : 'stalled';
          badgeTitle = focusStall.tooltip;
        } else if (focusStall?.level === 'interrupted' && rollup.status === 'idle') {
          badgeText = '超时已中断' + (snapshotStale ? ' · 最后已知' : '');
          badgeTitle = focusStall.tooltip;
        } else {
          badgeText = rollup.subLabel + (snapshotStale ? ' · 最后已知' : '');
        }
      }
    }
  } else if (activeView?.kind === 'task') {
    const actor = currentActorCard();
    if (actor) {
      const op = fallbackActorOperational(actor);
      const stall = resolveActorStall(actor, nowMs);
      codeText = actor.id;
      titleText = actor.title || actor.id;
      badgeStatus = op.status;
      nodeInfo = resolveWorkerNodeInfo(actor);
      if (stall?.isActiveWarn && op.status === 'running') {
        badgeText = stall.label + (snapshotStale ? ' · 最后已知' : '');
        badgeStallClass = stall.isHard ? 'stalled-hard' : 'stalled';
        badgeTitle = stall.tooltip;
      } else if (stall?.level === 'interrupted' && op.status === 'idle') {
        badgeText = '超时已中断' + (snapshotStale ? ' · 最后已知' : '');
        badgeTitle = stall.tooltip;
      } else {
        badgeText = op.subLabel + (snapshotStale ? ' · 最后已知' : '');
      }
    }
  }

  const urgentTotal = countUniqueUrgentTotal();

  const nextKey = JSON.stringify([
    codeText,
    titleText,
    badgeText,
    badgeStatus,
    badgeStallClass,
    badgeTitle,
    nodeInfo ? [nodeInfo.node, nodeInfo.source, nodeInfo.tooltip] : null,
    urgentTotal,
    expandAllTools,
  ]);
  if (!force && nextKey === topbarRenderKey) return;
  topbarRenderKey = nextKey;

  if (codeEl) codeEl.textContent = codeText;
  if (titleEl) titleEl.textContent = titleText;
  if (badgeEl) {
    badgeEl.hidden = !badgeText;
    badgeEl.textContent = badgeText;
    badgeEl.className = 'tb-badge'
      + (badgeStatus ? ' ' + badgeStatus : '')
      + (badgeStallClass ? ' ' + badgeStallClass : '');
    badgeEl.title = badgeTitle;
    if (typeof badgeEl.setAttribute === 'function' && typeof badgeEl.removeAttribute === 'function') {
      if (badgeTitle) badgeEl.setAttribute('aria-label', badgeTitle);
      else badgeEl.removeAttribute('aria-label');
    }
  }
  if (nodeBadgeEl) {
    if (nodeInfo) {
      nodeBadgeEl.hidden = false;
      nodeBadgeEl.className = 'node-badge ' + (nodeInfo.isRemote ? 'node-badge-remote' : 'node-badge-local');
      nodeBadgeEl.textContent = nodeInfo.label;
      nodeBadgeEl.title = nodeInfo.tooltip;
      nodeBadgeEl.dataset.node = nodeInfo.node;
      nodeBadgeEl.dataset.nodeKind = nodeInfo.isRemote ? 'remote' : 'local';
      nodeBadgeEl.dataset.nodeSource = nodeInfo.source;
      if (typeof nodeBadgeEl.setAttribute === 'function') {
        nodeBadgeEl.setAttribute('aria-label', nodeInfo.tooltip);
      }
    } else {
      nodeBadgeEl.hidden = true;
      nodeBadgeEl.className = 'node-badge';
      nodeBadgeEl.textContent = '';
      nodeBadgeEl.title = '';
      delete nodeBadgeEl.dataset.node;
      delete nodeBadgeEl.dataset.nodeKind;
      delete nodeBadgeEl.dataset.nodeSource;
      if (typeof nodeBadgeEl.removeAttribute === 'function') {
        nodeBadgeEl.removeAttribute('aria-label');
      }
    }
  }
  if (urgentBtn) {
    urgentBtn.hidden = urgentTotal === 0;
    if (urgentTotal > 0) {
      const dot = node('span', 'dot attention');
      const lbl = node('span', '', '待处理 ' + urgentTotal);
      urgentBtn.replaceChildren(dot, lbl);
    }
  }
  if (toolsBtn) {
    toolsBtn.textContent = expandAllTools ? '收起工具' : '展开工具';
  }
}

function updateFollowUI() {
  const pill = $('follow-pill');
  const jumpBtn = $('jump-btn');
  const jumpCount = $('jump-count');
  if (pill) {
    pill.textContent = followingBottom ? '● 粘底追踪中' : '○ 已暂停跟底';
    pill.className = 'follow-pill ' + (followingBottom ? 'following' : 'paused');
  }
  if (jumpBtn) {
    jumpBtn.hidden = followingBottom || !activeView;
  }
  if (jumpCount) {
    jumpCount.hidden = unreadCount <= 0;
    jumpCount.textContent = unreadCount > 0 ? '+' + unreadCount : '';
  }
}

function setBusinessScope(nextScope) {
  const normalized = nextScope || 'all';
  if (selectedScope === normalized) return;
  selectedScope = normalized;
  syncSidebarSelectionInPlace($('sidebar-list'));
  renderTopbar(false);
  renderScopeBar(true);
  renderTodoDock(true);
  renderStream(true);
  renderComposer();
  refreshDecisionGateHints();
  if (inspectorOpen) renderInspector();
}

function renderScopeBar(force) {
  const bar = $('scope-bar');
  const tabsEl = $('scope-tabs');
  const identityEl = $('scope-identity');
  const countEl = $('event-count');
  if (!bar) return;

  if (!activeView) {
    bar.hidden = true;
    scopeRenderKey = null;
    if (countEl) countEl.textContent = '0 条事件';
    updateFollowUI();
    return;
  }

  bar.hidden = false;
  if (activeView.kind === 'business') {
    const byId = taskMap();
    const biz = currentBusinessCard();
    const workers = (businessDetail?.workers || biz?.workers || []).map(w => resolveFullWorkerCard(w, byId));
    const coord = businessDetail?.coordinator || (biz?.owner?.taskId ? byId.get(biz.owner.taskId) : null);

    let identityText = '';
    let identityTooltip = '';
    if (selectedScope !== 'all' && selectedScope !== 'coordinator') {
      const w = workers.find(item => item.id === selectedScope) || byId.get(selectedScope);
      if (w) {
        identityText = actorExecutionIdentityText(w);
        const ni = resolveWorkerNodeInfo(w);
        identityTooltip = ni ? ni.tooltip : '';
      }
    } else if (selectedScope === 'coordinator') {
      if (coord) {
        identityText = actorExecutionIdentityText(coord);
      }
    } else if (workers.length === 1) {
      const sole = workers[0];
      identityText = actorExecutionIdentityText(sole);
      const ni = resolveWorkerNodeInfo(sole);
      identityTooltip = ni ? ni.tooltip : '';
    } else if (workers.length > 1 && biz) {
      identityText = 'v' + biz.version + ' · ' + workers.length + ' workers';
    } else if (coord) {
      identityText = actorExecutionIdentityText(coord);
    }
    if (!identityText && biz && (selectedScope === 'all' || selectedScope === 'coordinator')) {
      identityText = 'v' + biz.version + ' · ' + workers.length + ' workers';
    }

    const filteredCount = filteredBusinessEntries().length;
    if (identityEl) {
      identityEl.textContent = identityText;
      identityEl.title = identityTooltip;
    }
    if (countEl) countEl.textContent = filteredCount + ' 条事件';

    const nowMs = currentLiveNowMs();
    const nextKey = JSON.stringify([
      'biz',
      biz?.id,
      selectedScope,
      workers.map(w => {
        const op = fallbackActorOperational(w);
        const ni = resolveWorkerNodeInfo(w);
        const st = resolveActorStall(w, nowMs);
        return [w.id, w.title, op.status, op.subLabel || '', ni?.node || '', ni?.source || '', stallSignature(st)];
      }),
    ]);
    if (force || nextKey !== scopeRenderKey) {
      scopeRenderKey = nextKey;
      if (tabsEl) {
        const frag = document.createDocumentFragment();
        const showWorkerMeta = workers.length > 1;
        const addTab = (scopeKey, label, dotStatus, titleText, extra) => {
          const btn = node('button', 'scope-tab' + (selectedScope === scopeKey ? ' active' : ''));
          btn.type = 'button';
          btn.dataset.scope = scopeKey;
          if (titleText) btn.title = titleText;
          if (dotStatus) {
            const dotCls = extra?.stall?.isActiveWarn
              ? (dotStatus + (extra.stall.isHard ? ' stalled-hard' : ' stalled'))
              : dotStatus;
            btn.append(node('span', 'dot ' + dotCls + (dotStatus === 'running' ? ' pulse' : '')));
          }
          btn.append(node('span', 'scope-tab-label', label));
          if (extra?.nodeInfo) btn.append(buildNodeBadge(extra.nodeInfo, 'node-badge-sub'));
          if (extra?.stall?.isActiveWarn) {
            btn.append(node('span', 'scope-tab-stall' + (extra.stall.isHard ? ' hard' : ''), extra.stall.label));
          } else if (extra?.metaText) {
            btn.append(node('span', 'scope-tab-meta', extra.metaText));
          }
          btn.addEventListener('click', () => {
            setBusinessScope(scopeKey);
          });
          frag.append(btn);
        };
        addTab('all', '全部动态', null, '');
        addTab('coordinator', '协调者', coord ? fallbackActorOperational(coord).status : null, '');
        for (const w of workers) {
          const op = fallbackActorOperational(w);
          const ni = resolveWorkerNodeInfo(w);
          const st = op.status === 'running' ? resolveActorStall(w, nowMs) : null;
          const metaText = showWorkerMeta && op.status === 'completed' && op.subLabel ? op.subLabel : '';
          const titleParts = [ni ? ni.tooltip : (op.subLabel || ''), st?.isActiveWarn ? st.tooltip : ''].filter(Boolean);
          addTab(
            w.id,
            actorDisplayName(w.id, w.title, workers),
            op.status,
            titleParts.join(' | '),
            { nodeInfo: showWorkerMeta ? ni : null, metaText, stall: st },
          );
        }
        tabsEl.replaceChildren(frag);
      }
    }
  } else {
    const actor = currentActorCard();
    const identityText = actorExecutionIdentityText(actor);
    const nodeInfo = resolveWorkerNodeInfo(actor);
    if (identityEl) {
      identityEl.textContent = identityText;
      identityEl.title = nodeInfo ? nodeInfo.tooltip : '';
    }
    if (countEl) countEl.textContent = actorEvents.length + ' 条事件';

    const nextKey = JSON.stringify(['actor', activeView.kind, actor?.id || '']);
    if (force || nextKey !== scopeRenderKey) {
      scopeRenderKey = nextKey;
      if (tabsEl) {
        const label = activeView.kind === 'coordinator' ? '协调者实时流' : '执行者实时流';
        tabsEl.replaceChildren(node('span', 'scope-tab active', label));
      }
    }
  }

  updateFollowUI();
}

function toolFirstLine(text) {
  const line = String(text ?? '').split(/\r?\n/, 1)[0] || '';
  return line.length > 140 ? line.slice(0, 140) + '…' : line;
}

function buildToolItem(item) {
  const toolKey = item.id || ('tool:' + (item.taskId || '') + ':' + (item.key || item.seq));
  const isOpen = openToolKeys.has(toolKey)
    ? true
    : closedToolKeys.has(toolKey)
      ? false
      : expandAllTools;

  const details = node('details', 'tool-item');
  details.dataset.toolKey = toolKey;
  details.open = isOpen;
  details.addEventListener('toggle', () => {
    if (details.open) {
      openToolKeys.add(toolKey);
      closedToolKeys.delete(toolKey);
    } else {
      openToolKeys.delete(toolKey);
      closedToolKeys.add(toolKey);
    }
  });

  const isRunning = item.eventKind === 'tool_start' || item.kind === 'tool_start';
  const isErr = /fail|error|失败|异常|拒绝/i.test((item.label || '') + ' ' + (item.text || ''));
  const glyphChar = isRunning ? '◌' : isErr ? '✕' : '✓';
  const glyphCls = isRunning ? 'run' : isErr ? 'err' : 'ok';

  const summary = node('summary', '');
  const left = node('span', 'tool-left');
  left.append(
    node('span', 'tool-glyph ' + glyphCls, glyphChar),
    node('span', 'tool-verb', item.label || '工具调用'),
  );
  const argText = toolFirstLine(item.text);
  const argEl = node('span', 'tool-arg', argText);
  if (argText) argEl.title = argText;
  left.append(argEl);

  summary.append(left, node('span', 'tool-dur tnum', formatClock(item.createdAt)));
  details.append(summary);

  const metaLines = [
    'label: ' + (item.label || '—'),
    'kind: ' + (item.eventKind || item.kind || 'tool'),
    'turnId: ' + (item.turnId || '—'),
    'time: ' + formatExactTime(item.createdAt),
  ];
  if (item.text) metaLines.push('', item.text);
  details.append(node('pre', 'tool-output', metaLines.join('\n')));

  return details;
}

function buildPromptBlock(item) {
  const sec = node('section', 'prompt-block');
  const head = node('div', 'prompt-head');
  const who = node('span', '');
  who.append(node('span', 'prompt-caret', '›'), node('span', '', '你'));
  if (item.targetLabel) {
    who.append(node('span', 'prompt-target', '→ ' + item.targetLabel));
  }
  const chanLabel = item.channel === 'dashboard' ? '工作台' : item.channel === 'feishu' ? '飞书' : '输入';
  head.append(who, node('span', 'tnum', chanLabel + ' · ' + formatClock(item.createdAt)));

  const body = node('div', 'prompt-text', item.text);
  sec.append(head, body);

  if (Array.isArray(item.attachments) && item.attachments.length > 0) {
    const attWrap = node('div', 'prompt-attachments');
    for (const att of item.attachments) {
      const prefix = att.kind === 'image' ? '🖼 ' : '📎 ';
      attWrap.append(node('span', 'prompt-att-chip', prefix + (att.name || att.kind || '附件')));
    }
    sec.append(attWrap);
  }

  const disp = item.disposition || item.status;
  if (disp) {
    const label = DISPOSITION_LABELS[disp] || disp;
    const isQueued = disp === 'pending' || disp === 'held' || disp === 'delivering';
    const isErr = disp === 'failed' || disp === 'uncertain_barrier';
    const del = node('div', 'prompt-delivery' + (isQueued ? ' queued' : isErr ? ' err' : ''), label + (item.error ? ' · ' + item.error : ''));
    sec.append(del);
  }
  return sec;
}

function buildCollabBlock(item) {
  const sec = node('section', 'collab-block');
  const head = node('div', 'collab-head');
  const from = actorDisplayName(item.fromActorId, item.fromActorTitle);
  const to = item.toActorId || item.toActorTitle
    ? actorDisplayName(item.toActorId, item.toActorTitle)
    : '项目协调者';
  const routeEl = node('span', 'collab-route', '⇄ ' + from + ' → ' + to);
  routeEl.title = (item.fromActorTitle || from) + ' → ' + (item.toActorTitle || to);
  head.append(
    routeEl,
    node('span', 'tnum', (DISPOSITION_LABELS[item.disposition || item.status] || '') + (item.createdAt ? ' · ' + formatClock(item.createdAt) : '')),
  );
  const body = node('div', 'collab-text');
  appendFormattedText(body, item.text);
  sec.append(head, body);
  return sec;
}

function buildGroupReportBlock(item) {
  const sec = node('section', 'group-report-block');
  if (item.id) sec.dataset.messageId = item.id;
  const head = node('div', 'group-report-head');
  head.append(node('span', 'group-report-badge', '✦ 对外群汇报 · 飞书项目群'));
  const statusText = DISPOSITION_LABELS[item.disposition || item.status] || item.status || '已发送';
  const timeText = item.createdAt ? formatClock(item.createdAt) : '';
  head.append(node('span', 'tnum', timeText ? (statusText + ' · ' + timeText) : statusText));
  const body = node('div', 'group-report-text');
  appendFormattedText(body, item.text);
  sec.append(head, body);
  return sec;
}

function buildPhaseLine(label, text, createdAt, severity) {
  const row = node('div', 'phase-line' + (severity ? ' ' + severity : ''));
  row.append(
    node('span', 'phase-main', (label ? '[' + label + '] ' : '') + (text || '')),
    node('span', 'phase-time tnum', formatClock(createdAt)),
  );
  return row;
}

function ensureToolGroupMounted(details) {
  if (!details || details.__mounted) return;
  details.__mounted = true;
  const stack = details.__toolStack;
  const items = details.__toolItems;
  if (!stack || !Array.isArray(items)) return;
  const frag = document.createDocumentFragment();
  for (const item of items) frag.append(buildToolItem(item));
  stack.replaceChildren(frag);
}

function buildToolGroup(items) {
  const first = items[0];
  const last = items[items.length - 1];
  const firstKey = first.id || ('tool:' + (first.taskId || '') + ':' + (first.key || first.seq));
  const groupKey = 'group:' + firstKey;
  const isOpen = openToolKeys.has(groupKey)
    ? true
    : closedToolKeys.has(groupKey)
      ? false
      : expandAllTools;

  const hasRunning = items.some(it => it.eventKind === 'tool_start' || it.kind === 'tool_start');
  const hasErr = items.some(it => /fail|error|失败|异常|拒绝/i.test((it.label || '') + ' ' + (it.text || '')));
  const glyphChar = hasRunning ? '◌' : hasErr ? '✕' : '✓';
  const glyphCls = hasRunning ? 'run' : hasErr ? 'err' : 'ok';

  const groupLabelText = opened => hasRunning
    ? ('执行中 · ' + items.length + ' 次工具调用')
    : opened
      ? (items.length + ' 次工具调用')
      : ('已折叠 ' + items.length + ' 次工具调用');

  const details = node('details', 'tool-group');
  details.dataset.toolGroupKey = groupKey;
  details.open = isOpen;

  const summary = node('summary', 'tool-group-sum');
  const left = node('span', 'tool-group-left');
  const labelEl = node('span', 'tool-sum-label', groupLabelText(isOpen));
  left.append(
    node('span', 'tool-group-caret', '▸'),
    node('span', 'tool-glyph ' + glyphCls, glyphChar),
    labelEl,
  );
  const previewText = toolFirstLine(last.text) || last.label || '';
  if (previewText) {
    const previewEl = node('span', 'tool-group-preview', previewText);
    previewEl.title = previewText;
    left.append(previewEl);
  }
  summary.append(left, node('span', 'tool-dur tnum', formatClock(last.createdAt)));
  details.append(summary);

  const stack = node('div', 'tool-stack');
  details.__toolStack = stack;
  details.__toolItems = items;
  details.__mounted = false;
  details.__updateLabel = () => { labelEl.textContent = groupLabelText(details.open); };
  details.append(stack);

  if (isOpen) ensureToolGroupMounted(details);

  details.addEventListener('toggle', () => {
    labelEl.textContent = groupLabelText(details.open);
    if (details.open) {
      ensureToolGroupMounted(details);
      openToolKeys.add(groupKey);
      closedToolKeys.delete(groupKey);
    } else {
      openToolKeys.delete(groupKey);
      closedToolKeys.add(groupKey);
    }
  });

  return details;
}

function buildNarrativeParagraph(item, isLiveTail) {
  const para = node('div', 'narrative');
  if (item.id) para.dataset.eventId = item.id;
  appendFormattedText(para, item.text);
  const isDelta = item.eventKind === 'agent_delta' || item.kind === 'agent_delta' || item.eventKind === 'agent_start' || item.kind === 'agent_start';
  if (isDelta && isLiveTail) {
    para.append(node('span', 'cursor-blink'));
  }
  if (item.id) liveNarrativeNodes.set(item.id, para);
  return para;
}

function buildTurnBlock(group) {
  const sec = node('section', 'turn-block');
  sec.dataset.actorId = group.actorId || '';
  sec.dataset.turnId = group.turnId || '';
  const meta = node('div', 'turn-meta');
  const actorWrap = node('span', 'turn-actor');
  actorWrap.append(
    node('span', 'dot ' + (group.isLive ? 'running pulse' : 'completed')),
    node('strong', '', group.actorTitle || 'Agent'),
  );
  if (group.model) actorWrap.append(node('span', 'turn-model', group.model));
  meta.append(actorWrap, node('span', 'tnum', formatClock(group.createdAt)));
  sec.append(meta);

  let pendingTools = [];
  const flushTools = () => {
    if (pendingTools.length > 0) {
      sec.append(buildToolGroup(pendingTools));
      pendingTools = [];
    }
  };

  for (let i = 0; i < group.items.length; i++) {
    const item = group.items[i];
    if (item.type === 'TOOL_CALL') {
      pendingTools.push(item);
      continue;
    }
    flushTools();
    if (item.type === 'PHASE' || item.type === 'RETRY' || item.type === 'WAITING' || item.type === 'BLOCKER') {
      const sev = item.type === 'BLOCKER' ? 'err' : (item.type === 'RETRY' || item.type === 'WAITING') ? 'warn' : '';
      sec.append(buildPhaseLine(item.label, item.text, item.createdAt, sev));
      continue;
    }
    sec.append(buildNarrativeParagraph(item, group.isLive && i === group.items.length - 1));
  }
  flushTools();
  return sec;
}

function buildResolvedReceiptCard(gateKey, receipt) {
  const sec = node('section', 'gate-block resolved');
  sec.dataset.gateKey = gateKey;
  const head = node('div', 'gate-head');
  head.append(
    node('span', 'gate-label', '✓ ' + receipt.label),
    node('span', 'gate-fence tnum', receipt.meta || ''),
  );
  sec.append(head, node('div', 'gate-receipt', receipt.text));
  return sec;
}

function appendReadonlyLinks(container, actor) {
  const destinations = actor?.operational?.guidance?.destinations || [];
  let added = false;
  for (const dest of destinations) {
    const href = safeHttpUrl(dest.url);
    if (!href) continue;
    const link = node('a', '', dest.label + ' ↗');
    link.href = href;
    link.target = '_blank';
    link.rel = 'noreferrer';
    container.append(link);
    added = true;
  }
  const srcUrl = safeHttpUrl(actor?.sourceUrl);
  if (!added && srcUrl) {
    const link = node('a', '', '查看来源 ↗');
    link.href = srcUrl;
    link.target = '_blank';
    link.rel = 'noreferrer';
    container.append(link);
  }
}

function getOrInitDecisionDraft(decision) {
  let draft = decisionDrafts.get(decision.id);
  const opts = Array.isArray(decision.options) ? decision.options : [];
  if (!draft) {
    const rec = opts.find(o => o.recommended);
    const defaultId = rec ? rec.id : (opts.length === 1 ? opts[0].id : null);
    draft = { selectedOptionId: defaultId, customMode: false, note: '' };
    decisionDrafts.set(decision.id, draft);
  } else if (draft.selectedOptionId && !opts.some(o => o.id === draft.selectedOptionId)) {
    draft.selectedOptionId = null;
  }
  return draft;
}

function pruneClosedDecisionDrafts(decisions) {
  if (!Array.isArray(decisions)) return;
  for (const d of decisions) {
    if (d && d.id && d.status && d.status !== 'open') {
      decisionDrafts.delete(d.id);
    }
  }
}

function decisionHintText(interactive, busy, projectId, businessTaskId) {
  if (!interactive) return '只读模式 · 写操作已禁用';
  if (busy) return '正在提交拍板决定…';
  const opts = coordinatorCommandOptions(projectId || null, businessTaskId || null);
  return '提交后自动回传协调者'
    + (opts.mirrorToFeishu ? ' · 同步飞书群' : '')
    + (opts.interruptCurrentTurn ? ' · 将打断当前回合' : '');
}

function refreshDecisionGateHints() {
  const outputEl = $('output');
  if (!outputEl || typeof outputEl.querySelectorAll !== 'function') return;
  const interactive = isInteractive();
  for (const el of outputEl.querySelectorAll('.gate-block.kind-decision')) {
    const gateKey = el.dataset?.gateKey || '';
    const projectId = el.dataset?.projectId || null;
    const businessTaskId = el.dataset?.businessTaskId || null;
    const busy = inFlightActions.has(gateKey);
    const hints = typeof el.querySelectorAll === 'function' ? el.querySelectorAll('.gate-hint') : [];
    for (const hint of hints) {
      hint.textContent = decisionHintText(interactive, busy, projectId, businessTaskId);
    }
  }
}

function buildDecisionGate(decision, projectId) {
  const gateKey = 'decision:' + decision.id;
  const resolved = localResolvedGates.get(gateKey);
  if (resolved) return buildResolvedReceiptCard(gateKey, resolved);

  const sec = node('section', 'gate-block kind-decision');
  sec.dataset.gateKey = gateKey;
  sec.dataset.decisionId = decision.id;
  sec.dataset.projectId = projectId || '';
  sec.dataset.businessTaskId = decision.businessTaskId || '';

  const head = node('div', 'gate-head');
  head.append(node('span', 'gate-label', '▲ 待你拍板 · ' + decision.title));
  const headRight = node('span', 'gate-head-right');
  if (decision.businessTaskId && activeView?.kind === 'coordinator') {
    const linkedBiz = businessById(decision.businessTaskId);
    const linkBtn = node('button', 'gate-link-btn', linkedBiz ? businessShortCode(linkedBiz) : decision.businessTaskId);
    linkBtn.type = 'button';
    linkBtn.dataset.selectBusiness = decision.businessTaskId;
    linkBtn.addEventListener('click', () => { void selectBusinessTask(decision.businessTaskId); });
    headRight.append(linkBtn);
  }
  headRight.append(node('span', 'gate-fence tnum', formatClock(decision.createdAt || decision.updatedAt)));
  head.append(headRight);

  const promptEl = node('div', 'gate-prompt');
  appendFormattedText(promptEl, decision.summary || '');

  const draft = getOrInitDecisionDraft(decision);
  const interactive = isInteractive();
  const busy = inFlightActions.has(gateKey);

  const optsWrap = node('div', 'gate-opts');
  const optRefs = [];
  const noteInput = node('input', 'gate-note');
  noteInput.type = 'text';
  noteInput.dataset.decisionNote = decision.id;
  noteInput.value = draft.note || '';
  noteInput.disabled = !interactive || busy;

  const customActiveInit = !draft.selectedOptionId && Boolean(draft.customMode);
  const customBtn = node('button', 'gate-opt gate-opt-custom' + (customActiveInit ? ' selected' : ''));
  customBtn.type = 'button';
  customBtn.dataset.decisionCustomOption = 'true';
  if (typeof customBtn.setAttribute === 'function') customBtn.setAttribute('aria-pressed', String(customActiveInit));
  customBtn.disabled = !interactive || busy;
  const customRadio = node('span', 'gate-radio', customActiveInit ? '◉' : '○');
  const customBody = node('span', 'gate-opt-body');
  const customHead = node('span', 'gate-opt-head');
  customHead.append(node('span', 'gate-opt-title', '自定义方案'));
  customBody.append(customHead, node('span', 'gate-opt-desc', '不选以上预设，按下方输入的自定义决定执行'));
  customBtn.append(customRadio, customBody);

  const syncSelectionUi = () => {
    for (const ref of optRefs) {
      const active = ref.optionId === draft.selectedOptionId;
      setClass(ref.btn, 'selected', active);
      ref.radio.textContent = active ? '◉' : '○';
      if (typeof ref.btn.setAttribute === 'function') {
        ref.btn.setAttribute('aria-pressed', String(active));
      }
    }
    const customActive = !draft.selectedOptionId && Boolean(draft.customMode);
    setClass(customBtn, 'selected', customActive);
    customRadio.textContent = customActive ? '◉' : '○';
    if (typeof customBtn.setAttribute === 'function') {
      customBtn.setAttribute('aria-pressed', String(customActive));
    }
    if (customActive) {
      noteInput.placeholder = '请输入你的自定义拍板方案（必填）…';
    } else if (draft.selectedOptionId) {
      noteInput.placeholder = '补充意见或限制条件（选填）…';
    } else {
      noteInput.placeholder = '补充意见、限制条件，或直接输入自定义拍板方案…';
    }
  };

  for (const option of decision.options || []) {
    const isSel = draft.selectedOptionId === option.id;
    const btn = node('button', 'gate-opt' + (isSel ? ' selected' : ''));
    btn.type = 'button';
    btn.dataset.decisionOptionId = option.id;
    if (typeof btn.setAttribute === 'function') btn.setAttribute('aria-pressed', String(isSel));
    btn.disabled = !interactive || busy;

    const radio = node('span', 'gate-radio', isSel ? '◉' : '○');
    const body = node('span', 'gate-opt-body');
    const optHead = node('span', 'gate-opt-head');
    optHead.append(node('span', 'gate-opt-title', option.label));
    if (option.recommended) optHead.append(node('span', 'gate-opt-rec', '推荐'));
    body.append(optHead);
    if (option.description) body.append(node('span', 'gate-opt-desc', option.description));
    btn.append(radio, body);

    optRefs.push({ btn, radio, optionId: option.id });
    btn.addEventListener('click', () => {
      if (!isInteractive() || inFlightActions.has(gateKey)) return;
      if (draft.selectedOptionId === option.id) {
        draft.selectedOptionId = null;
        draft.customMode = Boolean((draft.note || '').trim());
      } else {
        draft.selectedOptionId = option.id;
        draft.customMode = false;
      }
      syncSelectionUi();
    });
    optsWrap.append(btn);
  }

  customBtn.addEventListener('click', () => {
    if (!isInteractive() || inFlightActions.has(gateKey)) return;
    draft.selectedOptionId = null;
    draft.customMode = true;
    syncSelectionUi();
    if (typeof noteInput.focus === 'function') noteInput.focus();
  });
  optsWrap.append(customBtn);

  syncSelectionUi();
  noteInput.addEventListener('input', () => {
    draft.note = noteInput.value || '';
    if (!draft.selectedOptionId && draft.note.trim() && !draft.customMode) {
      draft.customMode = true;
      syncSelectionUi();
    }
  });

  const foot = node('div', 'gate-foot');
  const actions = node('div', 'gate-actions');

  const confirmBtn = node('button', 'btn-cta', '确认拍板');
  confirmBtn.type = 'button';
  confirmBtn.dataset.gateAction = 'resolve-decision';
  confirmBtn.dataset.decisionId = decision.id;
  confirmBtn.disabled = !interactive || busy;
  confirmBtn.addEventListener('click', () => {
    const rawNote = typeof noteInput.value === 'string' ? noteInput.value : (draft.note || '');
    draft.note = rawNote;
    const trimmedNote = rawNote.trim();
    if (!draft.selectedOptionId && !trimmedNote) {
      showToast(draft.customMode ? '请输入自定义拍板方案' : '请先选择一个方案或填写拍板意见');
      if (typeof noteInput.focus === 'function') noteInput.focus();
      return;
    }
    void submitDecisionResponse(projectId, decision, 'resolved', draft.selectedOptionId, trimmedNote, gateKey);
  });

  const dismissBtn = node('button', 'btn-ghost', '关闭/暂不处理');
  dismissBtn.type = 'button';
  dismissBtn.dataset.gateAction = 'dismiss-decision';
  dismissBtn.dataset.decisionId = decision.id;
  dismissBtn.disabled = !interactive || busy;
  dismissBtn.addEventListener('click', () => {
    const rawNote = typeof noteInput.value === 'string' ? noteInput.value : (draft.note || '');
    draft.note = rawNote;
    void submitDecisionResponse(projectId, decision, 'dismissed', null, rawNote.trim(), gateKey);
  });

  actions.append(confirmBtn, dismissBtn);
  const hint = node('span', 'gate-hint', decisionHintText(interactive, busy, projectId, decision.businessTaskId || null));
  foot.append(actions, hint);

  sec.append(head, promptEl, optsWrap, noteInput, foot);
  return sec;
}

function hasFeishuApprovalCard(actor) {
  return Boolean(actor && (actor.role === 'coordinator' || isCoordinatorActorId(actor.id)) && actor.chatId);
}

function buildApprovalGate(actor, req) {
  const gateKey = 'approval:' + actor.id + ':' + req.id;
  const resolved = localResolvedGates.get(gateKey);
  if (resolved) return buildResolvedReceiptCard(gateKey, resolved);

  const sec = node('section', 'gate-block kind-approval');
  sec.dataset.gateKey = gateKey;
  sec.dataset.taskId = actor.id;
  sec.dataset.requestId = req.id;

  const titleLabel = (req.kind === 'permissions' ? '原生权限确认' : '原生执行审批') + ' · ' + actorDisplayName(actor.id, actor.title);
  const head = node('div', 'gate-head');
  head.append(
    node('span', 'gate-label', '▲ ' + titleLabel),
    node('span', 'gate-fence tnum', 'req:' + req.id + (req.turnId ? ' · turn:' + req.turnId : '')),
  );
  sec.append(head, node('div', 'gate-prompt', req.prompt || '等待人工审批'));

  const interactive = isInteractive();
  const busy = inFlightActions.has(gateKey);
  const foot = node('div', 'gate-foot');
  const actions = node('div', 'gate-actions');

  const approveBtn = node('button', 'btn-cta', '批准执行');
  approveBtn.type = 'button';
  approveBtn.dataset.gateAction = 'approve';
  approveBtn.dataset.taskId = actor.id;
  approveBtn.dataset.requestId = req.id;
  approveBtn.disabled = !interactive || busy;
  approveBtn.addEventListener('click', () => { void submitApproval(actor, req, 'approve', gateKey, titleLabel); });

  const rejectBtn = node('button', 'btn-ghost danger', '拒绝');
  rejectBtn.type = 'button';
  rejectBtn.dataset.gateAction = 'reject';
  rejectBtn.dataset.taskId = actor.id;
  rejectBtn.dataset.requestId = req.id;
  rejectBtn.disabled = !interactive || busy;
  rejectBtn.addEventListener('click', () => { void submitApproval(actor, req, 'reject', gateKey, titleLabel); });

  actions.append(approveBtn, rejectBtn);
  const hint = node('span', 'gate-hint');
  if (interactive) {
    hint.textContent = busy
      ? '正在提交审批…'
      : hasFeishuApprovalCard(actor)
        ? '幂等提交 · 同步关闭飞书侧卡片'
        : '幂等提交 · 直接驱动底层执行器';
  } else {
    hint.append(node('span', '', '只读模式 · 写操作已禁用'));
    appendReadonlyLinks(hint, actor);
  }
  foot.append(actions, hint);
  sec.append(foot);
  return sec;
}

function buildControlGate(actor, opts) {
  const hasBarrier = (actor.uncertainBarrierCount || 0) > 0;
  const suppressCompleted = Boolean(opts?.suppressCompletedFailure) && isFormallyCompletedActor(actor);
  const isFailed = !suppressCompleted && actor.status === 'failed';
  const isPaused = !suppressCompleted && actor.status === 'paused';
  if (!hasBarrier && !isFailed && !isPaused) return null;

  const action = hasBarrier ? 'release_uncertain' : 'resume';
  const gateKey = 'control:' + actor.id + ':' + action + ':' + (actor.updatedAt || 0);
  const resolved = localResolvedGates.get(gateKey);
  if (resolved) return buildResolvedReceiptCard(gateKey, resolved);

  const sec = node('section', 'gate-block kind-barrier');
  sec.dataset.gateKey = gateKey;
  sec.dataset.taskId = actor.id;

  const actorLabel = actorDisplayName(actor.id, actor.title);
  const titleLabel = hasBarrier
    ? ('未确认投递屏障 · ' + actorLabel)
    : isFailed
      ? ('执行失败待恢复 · ' + actorLabel)
      : ('执行已暂停 · ' + actorLabel);
  const head = node('div', 'gate-head');
  head.append(
    node('span', 'gate-label', '▲ ' + titleLabel),
    node('span', 'gate-fence tnum', hasBarrier ? (actor.uncertainBarrierCount + ' 条未确认屏障') : ('status:' + actor.status)),
  );

  const promptText = hasBarrier
    ? ('存在 ' + actor.uncertainBarrierCount + ' 条未确认投递屏障，为防重复副作用已暂停后续输入投递。确认远端状态后可释放屏障继续执行。')
    : (actor.reason || actor.recovery?.lastError || '当前执行者已停止推进，可手动恢复运行。');

  const interactive = isInteractive();
  const busy = inFlightActions.has(gateKey);
  const draftKey = 'control:' + actor.id + ':' + action;

  const noteInput = node('input', 'gate-note');
  noteInput.type = 'text';
  noteInput.value = controlGateDrafts.get(draftKey) || '';
  noteInput.placeholder = hasBarrier ? '可选审计备注（如：已确认远端无重复副作用）' : '可选恢复备注…';
  noteInput.disabled = !interactive || busy;
  noteInput.addEventListener('input', () => {
    const val = noteInput.value || '';
    if (val) controlGateDrafts.set(draftKey, val);
    else controlGateDrafts.delete(draftKey);
  });

  const foot = node('div', 'gate-foot');
  const actions = node('div', 'gate-actions');
  const ctaLabel = hasBarrier ? '释放投递屏障并继续' : '恢复运行';
  const ctaBtn = node('button', 'btn-cta', ctaLabel);
  ctaBtn.type = 'button';
  ctaBtn.dataset.gateAction = action;
  ctaBtn.dataset.taskId = actor.id;
  ctaBtn.disabled = !interactive || busy;
  ctaBtn.addEventListener('click', () => {
    void submitActorControl(actor.id, action, (noteInput.value || '').trim(), gateKey, titleLabel);
  });

  const inspectBtn = node('button', 'btn-ghost', '查看底层审计');
  inspectBtn.type = 'button';
  inspectBtn.addEventListener('click', openInspector);

  actions.append(ctaBtn, inspectBtn);
  const hint = node('span', 'gate-hint');
  if (interactive) {
    hint.textContent = busy ? '正在提交控制指令…' : '幂等提交 · 写入控制平面审计';
  } else {
    hint.append(node('span', '', '只读模式 · 写操作已禁用'));
    appendReadonlyLinks(hint, actor);
  }
  foot.append(actions, hint);
  sec.append(head, node('div', 'gate-prompt', promptText), noteInput, foot);
  return sec;
}

function buildBusinessLifecycleGate(biz) {
  if (!biz) return null;
  const rollup = businessRollup(biz);
  const isHistorical = biz.lifecycle?.kind === 'historical';
  const readyForAcceptance = biz.lifecycle?.kind === 'active' && rollup.subLabel === '待验收归档';
  if (!isHistorical && !readyForAcceptance) return null;

  const gateKey = 'biz-lifecycle:' + biz.id + ':v' + biz.version;
  const resolved = localResolvedGates.get(gateKey);
  if (resolved) return buildResolvedReceiptCard(gateKey, resolved);

  const sec = node('section', 'gate-block kind-business');
  sec.dataset.gateKey = gateKey;
  sec.dataset.businessTaskId = biz.id;

  const interactive = isInteractive();
  const busy = inFlightActions.has(gateKey);
  const head = node('div', 'gate-head');
  const titleLabel = isHistorical
    ? ('已归档（' + (biz.lifecycle.outcome === 'delivered' ? '已交付' : '已终止') + '）')
    : '结单验收归档';
  head.append(
    node('span', 'gate-label', '▲ ' + titleLabel),
    node('span', 'gate-fence tnum', 'v' + biz.version + ' · ' + biz.id),
  );

  const promptText = isHistorical
    ? ('归档摘要：' + (biz.lifecycle.summary || '无') + '。如需继续推进，可重新激活此业务任务。')
    : '全部关联执行者已完成正式交付，可确认交付归档或终止此业务任务。';

  const summaryDraftKey = 'biz-lifecycle:' + biz.id + ':' + (isHistorical ? 'historical' : 'active');
  const defaultSummary = isHistorical ? ('重新激活：' + biz.title) : ('全部执行者已完工，确认交付：' + biz.title);
  const summaryInput = node('input', 'gate-note');
  summaryInput.type = 'text';
  summaryInput.value = lifecycleGateDrafts.has(summaryDraftKey) ? lifecycleGateDrafts.get(summaryDraftKey) : defaultSummary;
  summaryInput.placeholder = isHistorical ? '重新激活说明…' : '交付或终止摘要…';
  summaryInput.disabled = !interactive || busy;
  summaryInput.addEventListener('input', () => {
    lifecycleGateDrafts.set(summaryDraftKey, summaryInput.value || '');
  });

  const foot = node('div', 'gate-foot');
  const actions = node('div', 'gate-actions');
  if (isHistorical) {
    const reopenBtn = node('button', 'btn-cta', '重新激活');
    reopenBtn.type = 'button';
    reopenBtn.dataset.gateAction = 'reopen';
    reopenBtn.disabled = !interactive || busy;
    reopenBtn.addEventListener('click', () => {
      const summary = (summaryInput.value || '').trim() || ('重新激活：' + biz.title);
      void submitBusinessLifecycle(biz, { kind: 'active', summary }, gateKey, '重新激活业务任务');
    });
    actions.append(reopenBtn);
  } else {
    const deliverBtn = node('button', 'btn-cta', '确认交付归档');
    deliverBtn.type = 'button';
    deliverBtn.dataset.gateAction = 'deliver';
    deliverBtn.disabled = !interactive || busy;
    deliverBtn.addEventListener('click', () => {
      const summary = (summaryInput.value || '').trim() || ('确认交付：' + biz.title);
      void submitBusinessLifecycle(biz, { kind: 'historical', outcome: 'delivered', summary }, gateKey, '确认交付归档');
    });
    const termBtn = node('button', 'btn-ghost danger', '终止任务');
    termBtn.type = 'button';
    termBtn.dataset.gateAction = 'terminate';
    termBtn.disabled = !interactive || busy;
    termBtn.addEventListener('click', () => {
      const summary = (summaryInput.value || '').trim() || ('终止任务：' + biz.title);
      void submitBusinessLifecycle(biz, { kind: 'historical', outcome: 'terminated', summary }, gateKey, '终止业务任务');
    });
    actions.append(deliverBtn, termBtn);
  }

  const hint = node('span', 'gate-hint', interactive ? (busy ? '正在提交状态变更…' : '乐观锁 v' + biz.version + ' 校验') : '只读模式 · 写操作已禁用');
  foot.append(actions, hint);
  sec.append(head, node('div', 'gate-prompt', promptText), summaryInput, foot);
  return sec;
}

async function postJson(url, body, idempotencyPrefix) {
  const key = makeIdempotencyKey(idempotencyPrefix);
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Idempotency-Key': key,
    },
    body: JSON.stringify(body),
  });
  let data = null;
  try { data = await response.json(); } catch { data = null; }
  return { ok: response.ok, status: response.status, data, idempotencyKey: key };
}

async function submitApproval(actor, req, decision, gateKey, titleLabel) {
  if (!isInteractive() || inFlightActions.has(gateKey)) return;
  inFlightActions.add(gateKey);
  renderStream(true);
  try {
    const res = await postJson('/api/tasks/' + encodeURIComponent(actor.id) + '/approvals', {
      requestId: req.id,
      threadId: req.threadId || actor.threadId || '',
      turnId: req.turnId || actor.turnId || '',
      epoch: req.connectionEpoch || '',
      decision,
    }, 'approval');

    const feishuSynced = hasFeishuApprovalCard(actor);
    if (res.ok) {
      localResolvedGates.set(gateKey, {
        label: titleLabel,
        text: feishuSynced
          ? (decision === 'approve' ? '已批准执行，飞书侧卡片已同步收敛' : '已拒绝执行，飞书侧卡片已同步关闭')
          : (decision === 'approve' ? '已批准执行，控制平面已提交至底层执行器' : '已拒绝执行，已通知底层执行器'),
        meta: (decision === 'approve' ? '已批准' : '已拒绝') + ' · ' + formatClock(Date.now()),
      });
      ++resolvedGatesRevision;
      showToast(decision === 'approve' ? '已批准执行' : '已拒绝执行');
      await refreshActiveAfterWrite();
    } else if (res.status === 409) {
      const conflictMsg = feishuSynced ? '该审批已由飞书或其他端处理，已同步最新状态' : '该审批已被处理，已同步最新状态';
      localResolvedGates.set(gateKey, {
        label: titleLabel,
        text: conflictMsg,
        meta: '409 已收敛 · ' + formatClock(Date.now()),
      });
      ++resolvedGatesRevision;
      showToast(conflictMsg);
      await refreshActiveAfterWrite();
    } else {
      showToast((res.data && res.data.error) || ('审批提交失败 · HTTP ' + res.status));
    }
  } catch (error) {
    showToast('审批提交失败：' + (error?.message || String(error)));
  } finally {
    inFlightActions.delete(gateKey);
    renderStream(true);
  }
}

async function submitActorControl(taskId, action, reason, gateKey, titleLabel) {
  if (!isInteractive() || inFlightActions.has(gateKey)) return;
  inFlightActions.add(gateKey);
  renderStream(true);
  if (inspectorOpen) renderInspector();
  try {
    const payload = reason ? { action, reason } : { action };
    const res = await postJson('/api/tasks/' + encodeURIComponent(taskId) + '/control', payload, 'ctrl');
    if (res.ok) {
      controlGateDrafts.delete('control:' + taskId + ':' + action);
      const msg = action === 'release_uncertain'
        ? '已释放未确认投递屏障并恢复投递'
        : action === 'pause'
          ? '已暂停执行者'
          : '已恢复执行者运行';
      localResolvedGates.set(gateKey, {
        label: titleLabel,
        text: msg + (reason ? ' · ' + reason : ''),
        meta: '200 · ' + formatClock(Date.now()),
      });
      ++resolvedGatesRevision;
      showToast(msg);
      await refreshActiveAfterWrite();
    } else {
      showToast((res.data && res.data.error) || ('控制操作失败 · HTTP ' + res.status));
    }
  } catch (error) {
    showToast('控制操作失败：' + (error?.message || String(error)));
  } finally {
    inFlightActions.delete(gateKey);
    renderStream(true);
    if (inspectorOpen) renderInspector();
  }
}

async function submitBusinessLifecycle(biz, lifecycle, gateKey, titleLabel) {
  if (!isInteractive() || inFlightActions.has(gateKey)) return;
  inFlightActions.add(gateKey);
  renderStream(true);
  if (inspectorOpen) renderInspector();
  try {
    const { mirrorToFeishu } = coordinatorCommandOptions(biz.projectId || null, biz.id || null);
    const res = await postJson('/api/business-tasks/' + encodeURIComponent(biz.id) + '/lifecycle', {
      expectedVersion: biz.version,
      lifecycle,
      mirrorToFeishu,
    }, 'biz');
    if (res.ok) {
      lifecycleGateDrafts.delete('biz-lifecycle:' + biz.id + ':active');
      lifecycleGateDrafts.delete('biz-lifecycle:' + biz.id + ':historical');
      const doneMsg = lifecycle.kind === 'active'
        ? '已重新激活业务任务'
        : lifecycle.outcome === 'delivered'
          ? '已确认交付归档'
          : '已终止业务任务';
      localResolvedGates.set(gateKey, {
        label: titleLabel,
        text: doneMsg + ' · ' + lifecycle.summary,
        meta: '200 · ' + formatClock(Date.now()),
      });
      ++resolvedGatesRevision;
      showToast(doneMsg);
      await refreshActiveAfterWrite();
    } else if (res.status === 409) {
      lifecycleGateDrafts.delete('biz-lifecycle:' + biz.id + ':active');
      lifecycleGateDrafts.delete('biz-lifecycle:' + biz.id + ':historical');
      showToast('业务任务版本已变更，正在同步最新状态');
      await refreshActiveAfterWrite();
    } else {
      showToast((res.data && res.data.error) || ('状态变更失败 · HTTP ' + res.status));
    }
  } catch (error) {
    showToast('状态变更失败：' + (error?.message || String(error)));
  } finally {
    inFlightActions.delete(gateKey);
    renderStream(true);
    if (inspectorOpen) renderInspector();
  }
}

async function submitDecisionResponse(projectId, decision, outcome, selectedOptionId, note, gateKey) {
  if (!isInteractive() || inFlightActions.has(gateKey)) return;
  inFlightActions.add(gateKey);
  renderStream(true);
  try {
    const { mirrorToFeishu, interruptCurrentTurn: interruptOn } = coordinatorCommandOptions(projectId, decision.businessTaskId || null);
    const payload = {
      outcome,
      mirrorToFeishu,
      interruptCurrentTurn: interruptOn,
    };
    if (outcome === 'resolved' && selectedOptionId) {
      payload.selectedOptionId = selectedOptionId;
    }
    if (note) {
      payload.note = note;
    }
    const res = await postJson(
      '/api/projects/' + encodeURIComponent(projectId) + '/decisions/' + encodeURIComponent(decision.id) + '/respond',
      payload,
      'decision',
    );
    const titleLabel = '待你拍板 · ' + decision.title;
    if (res.ok) {
      decisionDrafts.delete(decision.id);
      let receiptText;
      let metaLabel;
      if (outcome === 'dismissed') {
        receiptText = note ? ('已关闭待决策 · ' + note) : '已关闭待决策，暂不处理';
        metaLabel = '已关闭';
      } else {
        const chosenOpt = (decision.options || []).find(o => o.id === selectedOptionId);
        const parts = [];
        if (chosenOpt) parts.push('已选：' + chosenOpt.label);
        if (note) parts.push(chosenOpt ? note : ('自定义方案：' + note));
        receiptText = parts.length > 0 ? parts.join(' · ') : '已拍板并通知协调者';
        metaLabel = '已拍板';
      }
      localResolvedGates.set(gateKey, {
        label: titleLabel,
        text: receiptText,
        meta: metaLabel + ' · ' + formatClock(Date.now()),
        projectId,
        businessTaskId: decision.businessTaskId || null,
      });
      ++resolvedGatesRevision;
      showToast(outcome === 'dismissed' ? '已关闭待决策' : '已拍板并通知协调者');
      await refreshActiveAfterWrite();
    } else if (res.status === 409) {
      decisionDrafts.delete(decision.id);
      localResolvedGates.set(gateKey, {
        label: titleLabel,
        text: '该待决策已在飞书或其他端处理，已同步最新状态',
        meta: '409 已收敛 · ' + formatClock(Date.now()),
        projectId,
        businessTaskId: decision.businessTaskId || null,
      });
      ++resolvedGatesRevision;
      showToast('该待决策已在飞书或其他端处理，已同步最新状态');
      await refreshActiveAfterWrite();
    } else {
      showToast((res.data && res.data.error) || ('拍板提交失败 · HTTP ' + res.status));
    }
  } catch (error) {
    showToast('拍板提交失败：' + (error?.message || String(error)));
  } finally {
    inFlightActions.delete(gateKey);
    renderStream(true);
    if (inspectorOpen) renderInspector();
  }
}

async function refreshActiveAfterWrite() {
  invalidateViewCache(currentViewCacheKey());
  snapshotEtag = '';
  await refresh();
  if (!activeView) return;
  if (activeView.kind === 'business') {
    await refreshBusinessDetailInBackground(activeView.businessTaskId, activeRequestToken);
  } else {
    await refreshActorDetailInBackground(activeView.taskId, activeRequestToken);
  }
}

function isCoordinatorActorId(actorId, coordId) {
  if (!actorId) return false;
  if (coordId && actorId === coordId) return true;
  const card = taskMap().get(actorId);
  if (card && card.role === 'coordinator') return true;
  return projectsList().some(p => p.coordinatorTaskId === actorId);
}

function isCoordinatorExecutionEntry(entry, coordId) {
  return Boolean(
    entry
    && entry.kind === 'execution'
    && (entry.actorRole === 'coordinator' || isCoordinatorActorId(entry.actorId, coordId)),
  );
}

function matchesBusinessScope(entry, coordId) {
  if (!entry || entry.kind === 'gate') return false;
  if (isCoordinatorExecutionEntry(entry, coordId)) return false;
  if (selectedScope === 'all') return true;
  if (selectedScope === 'coordinator') {
    return entry.actorRole === 'coordinator'
      || entry.actorId === coordId
      || entry.kind === 'lifecycle'
      || (entry.kind === 'user_input' && !entry.actorRole)
      || (entry.kind === 'agent_message' && (entry.meta?.fromActorId === coordId || entry.meta?.toActorId === coordId));
  }
  return entry.actorId === selectedScope
    || entry.meta?.fromActorId === selectedScope
    || entry.meta?.toActorId === selectedScope;
}

function filteredBusinessEntries() {
  if (!activeView || activeView.kind !== 'business') return [];
  const biz = currentBusinessCard();
  const coordId = businessDetail?.coordinator?.id || biz?.owner?.taskId || null;
  return businessTimeline.filter(entry => matchesBusinessScope(entry, coordId));
}

function rebuildActorEventIndex() {
  actorEventIndexById = new Map();
  for (let i = 0; i < actorEvents.length; i++) {
    actorEventIndexById.set(actorEvents[i].id, i);
  }
}

function rebuildBusinessTimelineIndex() {
  businessTimelineIndexById = new Map();
  for (let i = 0; i < businessTimeline.length; i++) {
    businessTimelineIndexById.set(businessTimeline[i].id, i);
  }
}

function mergeMessagesById(existing, incoming) {
  const map = new Map();
  for (const item of existing || []) if (item && item.id) map.set(item.id, item);
  for (const item of incoming || []) if (item && item.id) map.set(item.id, item);
  return [...map.values()].sort((a, b) => ((a.createdAt ?? Infinity) - (b.createdAt ?? Infinity)) || ((a.seq || 0) - (b.seq || 0)) || String(a.id).localeCompare(String(b.id)));
}

function mergeNormalizedEventsById(existing, incoming, maxKeep) {
  const map = new Map();
  for (const item of existing || []) if (item && item.id) map.set(item.id, item);
  for (const item of incoming || []) if (item && item.id) map.set(item.id, item);
  const sorted = [...map.values()].sort((a, b) => ((a.createdAt ?? Infinity) - (b.createdAt ?? Infinity)) || ((a.seq || 0) - (b.seq || 0)) || String(a.id).localeCompare(String(b.id)));
  return maxKeep && sorted.length > maxKeep ? sorted.slice(-maxKeep) : sorted;
}

function refreshHistoryBanner() {
  const banner = canUseDomNode(historyBannerEl) ? historyBannerEl : null;
  if (!banner) return;
  const frag = document.createDocumentFragment();
  if (historyHasMore) {
    const btn = node('button', 'history-load-btn', historyLoading ? '正在加载更早历史…' : historyError ? '加载失败，点击重试' : '↑ 加载更早历史记录');
    btn.type = 'button';
    btn.id = 'history-load-btn';
    btn.disabled = historyLoading;
    btn.addEventListener('click', () => { void loadOlderHistory(); });
    frag.append(btn);
  } else if (loadedHistoryPages > 0) {
    frag.append(node('span', 'history-end-note', '已显示全部历史记录'));
  }
  banner.replaceChildren(frag);
  banner.hidden = !historyHasMore && loadedHistoryPages === 0;
}

function buildActorStreamItemsFrom(actor, messagesSource, eventsSource, detailFallback) {
  const items = [];
  const hasMessages = Array.isArray(messagesSource) && messagesSource.length > 0;

  if (hasMessages) {
    for (const msg of messagesSource) {
      if (msg.kind === 'user_input') {
        items.push({
          sortAt: msg.createdAt ?? Infinity,
          sortSeq: msg.seq ?? 0,
          renderKind: 'prompt',
          data: msg,
        });
      } else if (msg.kind === 'agent_message') {
        items.push({
          sortAt: msg.createdAt ?? Infinity,
          sortSeq: msg.seq ?? 0,
          renderKind: 'collab',
          data: msg,
        });
      } else if (
        msg.kind === 'group_output'
        && msg.outboxKind === 'explicit_group'
        && msg.disposition !== 'filtered_no_group'
      ) {
        items.push({
          sortAt: msg.createdAt ?? Infinity,
          sortSeq: msg.seq ?? 0,
          renderKind: 'group_report',
          data: msg,
        });
      } else if (msg.kind === 'source_event') {
        const preview = String(msg.text || '').replace(/\s+/g, ' ').trim();
        items.push({
          sortAt: msg.createdAt ?? Infinity,
          sortSeq: msg.seq ?? 0,
          renderKind: 'phase',
          data: {
            label: msg.fromActorId || msg.fromActorTitle ? ('事件 · ' + actorDisplayName(msg.fromActorId, msg.fromActorTitle)) : '系统事件',
            text: preview.length > 160 ? preview.slice(0, 160) + '…' : preview,
            createdAt: msg.createdAt ?? null,
            severity: msg.disposition === 'failed' || msg.disposition === 'uncertain_barrier' ? 'err' : 'normal',
          },
        });
      }
    }
  } else if (detailFallback) {
    const inputs = detailFallback.inputs || [];
    const hasInputInEvents = (eventsSource || []).some(ev => ev.type === 'INPUT');
    if (!hasInputInEvents) {
      inputs.forEach((inp, idx) => {
        items.push({
          sortAt: inp.createdAt ?? 0,
          sortSeq: -(inputs.length - idx),
          renderKind: 'prompt',
          data: {
            channel: 'feishu',
            createdAt: inp.createdAt ?? null,
            text: inp.text || '',
            status: inp.status || '',
            error: inp.error || null,
            attachments: inp.attachments || [],
          },
        });
      });
    }
    const outputs = detailFallback.outputs || [];
    if (outputs.length > 0 && (eventsSource || []).length === 0) {
      outputs.forEach((out, idx) => {
        items.push({
          sortAt: Infinity,
          sortSeq: idx + 1,
          renderKind: 'execution',
          data: normalizeActorEvent({
            id: 'out:' + (out.id || idx),
            seq: idx + 1,
            taskId: actor?.id || '',
            kind: 'agent_message',
            type: 'OUTPUT',
            label: '业务输出',
            text: out.text || '',
            createdAt: null,
          }),
        });
      });
    }
  }

  for (const ev of eventsSource || []) {
    if (hasMessages && ev.type === 'INPUT') continue;
    items.push({
      sortAt: ev.createdAt ?? Infinity,
      sortSeq: ev.seq ?? 0,
      renderKind: 'execution',
      data: ev,
    });
  }

  items.sort((a, b) => (a.sortAt - b.sortAt) || (a.sortSeq - b.sortSeq));
  return items;
}

function buildActorStreamItems(actor) {
  return buildActorStreamItemsFrom(actor, actorDetail?.messages, actorEvents, actorDetail);
}

function buildActorItemsFragment(merged, actor) {
  const frag = document.createDocumentFragment();
  let currentTurn = null;
  const flushTurn = () => {
    if (currentTurn) {
      frag.append(buildTurnBlock(currentTurn));
      currentTurn = null;
    }
  };
  const actorModel = actorExecutionIdentityText(actor);
  const actorLive = Boolean(actor && (actor.status === 'running' || actor.executionStatus === 'running'));
  const defaultActorTitle = actorDisplayName(actor?.id || '', actor?.title);

  for (const item of merged) {
    if (item.renderKind === 'execution') {
      const ev = item.data;
      const sameTurn = currentTurn && (currentTurn.turnId || '') === (ev.turnId || '');
      if (!sameTurn) {
        flushTurn();
        currentTurn = {
          actorId: actor?.id || ev.taskId,
          actorTitle: actor?.id ? defaultActorTitle : actorDisplayName(ev.taskId, ''),
          model: actorModel,
          turnId: ev.turnId || null,
          createdAt: ev.createdAt,
          isLive: actorLive,
          items: [],
        };
      }
      currentTurn.items.push(ev);
      continue;
    }
    flushTurn();
    if (item.renderKind === 'prompt') frag.append(buildPromptBlock(item.data));
    else if (item.renderKind === 'collab') frag.append(buildCollabBlock(item.data));
    else if (item.renderKind === 'group_report') frag.append(buildGroupReportBlock(item.data));
    else if (item.renderKind === 'phase') frag.append(buildPhaseLine(item.data.label, item.data.text, item.data.createdAt, item.data.severity));
  }
  flushTurn();
  return frag;
}

function buildBusinessEntriesFragment(entries, workers, coord, byId) {
  const frag = document.createDocumentFragment();
  let currentTurn = null;
  const flushTurn = () => {
    if (currentTurn) {
      frag.append(buildTurnBlock(currentTurn));
      currentTurn = null;
    }
  };

  const actorModelMap = new Map();
  if (coord) {
    const coordIdText = actorExecutionIdentityText(coord);
    if (coordIdText) actorModelMap.set(coord.id, coordIdText);
  }
  for (const w of workers) {
    const full = resolveFullWorkerCard(w, byId);
    const wIdText = actorExecutionIdentityText(full);
    if (wIdText) actorModelMap.set(full.id, wIdText);
  }

  for (const entry of entries) {
    if (entry.kind === 'execution') {
      const sameTurn = currentTurn
        && currentTurn.actorId === entry.actorId
        && (currentTurn.turnId || '') === (entry.turnId || '');
      if (!sameTurn) {
        flushTurn();
        const card = byId.get(entry.actorId);
        currentTurn = {
          actorId: entry.actorId,
          actorTitle: actorDisplayName(entry.actorId, entry.actorTitle, workers),
          model: actorModelMap.get(entry.actorId) || '',
          turnId: entry.turnId || null,
          createdAt: entry.createdAt,
          isLive: Boolean(card && (card.status === 'running' || card.executionStatus === 'running')),
          items: [],
        };
      }
      currentTurn.items.push(entry);
      continue;
    }
    flushTurn();
    if (entry.kind === 'lifecycle') {
      let phaseText = entry.text;
      if (entry.eventKind === 'assigned') {
        const idMatch = /\(([^()]+)\)\s*$/.exec(String(entry.text || ''));
        if (idMatch?.[1]) phaseText = actorDisplayName(idMatch[1], '', workers);
      }
      frag.append(buildPhaseLine(entry.label, phaseText, entry.createdAt, ''));
    } else if (entry.kind === 'user_input') {
      frag.append(buildPromptBlock({
        channel: entry.meta?.channel || 'feishu',
        createdAt: entry.createdAt,
        text: entry.text,
        status: entry.meta?.status,
        disposition: entry.meta?.disposition,
        targetLabel: entry.actorRole === 'worker' ? actorDisplayName(entry.actorId, entry.actorTitle, workers) : null,
      }));
    } else if (entry.kind === 'agent_message') {
      frag.append(buildCollabBlock({
        fromActorId: entry.meta?.fromActorId || entry.actorId,
        fromActorTitle: entry.meta?.fromActorTitle || entry.actorTitle,
        toActorId: entry.meta?.toActorId,
        toActorTitle: entry.meta?.toActorTitle,
        status: entry.meta?.status,
        disposition: entry.meta?.disposition,
        createdAt: entry.createdAt,
        text: entry.text,
      }));
    }
  }
  flushTurn();
  return frag;
}

function openDecisionsForBusiness(biz) {
  if (!biz) return [];
  const hasDetail = businessDetail && businessDetail.businessTask?.id === biz.id && Array.isArray(businessDetail.decisions);
  const source = hasDetail ? businessDetail.decisions : (biz.openDecisions || []);
  return source.filter(d => d && d.status === 'open');
}

function openDecisionsForCoordinator(projectId, actor) {
  if (Array.isArray(actorDetail?.decisions)) {
    return actorDetail.decisions.filter(d => d && d.status === 'open');
  }
  if (Array.isArray(actor?.openDecisions) && actor.openDecisions.length > 0) {
    return actor.openDecisions.filter(d => d && d.status === 'open');
  }
  return (snapshot?.decisions || []).filter(d => d && d.projectId === projectId && d.status === 'open');
}

function renderStream(force) {
  const outputEl = $('output');
  if (!outputEl) return;

  if (!activeView) {
    const emptyKey = JSON.stringify(['empty', Boolean(snapshot)]);
    if (!force && streamRenderKey === emptyKey) return;
    streamRenderKey = emptyKey;
    streamItemsHostEl = null;
    historyBannerEl = null;
    outputEl.replaceChildren(node('div', 'empty-stage', snapshot ? '从左侧选择一个项目协调者、业务任务或执行者，或按 ⌘K 快速跳转。' : '正在连接控制平面…'));
    return;
  }

  const interactive = isInteractive();
  const byId = taskMap();

  if (activeView.kind === 'business') {
    const biz = currentBusinessCard();
    const workers = businessDetail?.workers || (biz?.workers || []).map(w => byId.get(w.id) || w);
    const coord = businessDetail?.coordinator || (biz?.owner?.taskId ? byId.get(biz.owner.taskId) : null);
    const visible = filteredBusinessEntries();

    const gateActors = [];
    if (selectedScope === 'all') {
      if (coord) gateActors.push(coord);
      for (const w of workers) gateActors.push(byId.get(w.id) || w);
    } else if (selectedScope === 'coordinator') {
      if (coord) gateActors.push(coord);
    } else {
      const target = workers.find(w => w.id === selectedScope);
      if (target) gateActors.push(byId.get(target.id) || target);
    }

    const bizOpenDecisions = openDecisionsForBusiness(biz);
    const gateSig = gateActors.map(a => [a.id, a.status, actorFormalCompletion(a), a.uncertainBarrierCount || 0, (a.pendingRequests || []).map(r => r.id).join(',')]);
    const decisionSig = bizOpenDecisions.map(d => d.id + ':' + d.updatedAt);
    const nextKey = JSON.stringify([
      'biz',
      biz?.id,
      biz?.version,
      biz?.lifecycle?.kind,
      selectedScope,
      streamRevision,
      interactive,
      resolvedGatesRevision,
      [...inFlightActions],
      gateSig,
      decisionSig,
    ]);
    if (!force && nextKey === streamRenderKey) return;
    streamRenderKey = nextKey;
    liveNarrativeNodes.clear();

    const frag = document.createDocumentFragment();
    if (biz) {
      const srcBlock = node('div', 'source-block');
      const meta = node('div', 'source-meta');
      meta.append(
        node('span', '', businessSourceLabel(biz.source)),
        node('span', '', '·'),
        node('span', '', 'v' + biz.version),
        node('span', '', '·'),
        node('span', '', businessRollup(biz).subLabel || '进行中'),
      );
      const srcUrl = biz.source?.kind === 'issue' ? safeHttpUrl(biz.source.url) : null;
      if (srcUrl) {
        const link = node('a', '', '来源 ↗');
        link.href = srcUrl;
        link.target = '_blank';
        link.rel = 'noreferrer';
        meta.append(node('span', '', '·'), link);
      }
      srcBlock.append(meta);
      const bodyText = businessSourceText(biz.source);
      if (bodyText && bodyText !== biz.title) {
        srcBlock.append(node('div', 'source-body', bodyText));
      }
      frag.append(srcBlock);
    }

    const banner = node('div', 'history-banner');
    banner.id = 'history-banner';
    frag.append(banner);

    const itemsHost = node('div', 'stream-items-host');
    itemsHost.id = 'stream-items-host';
    itemsHost.append(buildBusinessEntriesFragment(visible, workers, coord, byId));
    frag.append(itemsHost);

    const gatesHost = node('div', 'stream-gates-host');
    gatesHost.id = 'stream-gates-host';
    let renderedGateCount = 0;
    const seenGateKeys = new Set();
    for (const decision of bizOpenDecisions) {
      const key = 'decision:' + decision.id;
      seenGateKeys.add(key);
      gatesHost.append(buildDecisionGate(decision, biz.projectId));
      renderedGateCount++;
    }
    for (const actor of gateActors) {
      const pending = (actor.pendingRequests || []).filter(r => r.kind === 'approval' || r.kind === 'permissions');
      for (const req of pending) {
        const key = 'approval:' + actor.id + ':' + req.id;
        seenGateKeys.add(key);
        gatesHost.append(buildApprovalGate(actor, req));
        renderedGateCount++;
      }
      const ctrl = buildControlGate(actor, { suppressCompletedFailure: selectedScope === 'all' });
      if (ctrl) {
        if (ctrl.dataset.gateKey) seenGateKeys.add(ctrl.dataset.gateKey);
        gatesHost.append(ctrl);
        renderedGateCount++;
      }
    }

    const bizGate = buildBusinessLifecycleGate(biz);
    if (bizGate) {
      if (bizGate.dataset.gateKey) seenGateKeys.add(bizGate.dataset.gateKey);
      gatesHost.append(bizGate);
      renderedGateCount++;
    }

    for (const [key, receipt] of localResolvedGates.entries()) {
      if (seenGateKeys.has(key)) continue;
      if (
        key.startsWith('biz-lifecycle:' + (biz?.id || '') + ':')
        || (key.startsWith('decision:') && receipt.businessTaskId === biz?.id)
        || gateActors.some(a => key.includes(':' + a.id + ':'))
      ) {
        gatesHost.append(buildResolvedReceiptCard(key, receipt));
        renderedGateCount++;
      }
    }
    frag.append(gatesHost);

    if (visible.length === 0 && renderedGateCount === 0) {
      itemsHost.append(node('div', 'empty-stage', detailLoading ? '正在加载任务执行流…' : '当前筛选下暂无可见事件。'));
    }

    outputEl.replaceChildren(frag);
    streamItemsHostEl = itemsHost;
    historyBannerEl = banner;
    refreshHistoryBanner();
    renderScopeBar(false);
    if (followingBottom) scrollStreamToBottom(false);
    return;
  }

  const actor = currentActorCard();
  const pending = (actor?.pendingRequests || []).filter(r => r.kind === 'approval' || r.kind === 'permissions');
  const coordOpenDecisions = activeView.kind === 'coordinator' ? openDecisionsForCoordinator(activeView.projectId, actor) : [];
  const nextKey = JSON.stringify([
    activeView.kind,
    activeView.taskId,
    streamRevision,
    interactive,
    resolvedGatesRevision,
    [...inFlightActions],
    actor?.status || '',
    actor?.uncertainBarrierCount || 0,
    pending.map(r => r.id),
    coordOpenDecisions.map(d => d.id + ':' + d.updatedAt),
    activeView.kind === 'coordinator'
      ? businessTasksList().filter(b => b.projectId === activeView.projectId && b.lifecycle?.kind === 'active').map(b => [b.id, businessRollup(b).status, businessUrgentCount(b, byId)])
      : null,
  ]);
  if (!force && nextKey === streamRenderKey) return;
  streamRenderKey = nextKey;
  liveNarrativeNodes.clear();

  const frag = document.createDocumentFragment();

  if (activeView.kind === 'coordinator') {
    const activeBiz = businessTasksList().filter(b => b.projectId === activeView.projectId && b.lifecycle?.kind === 'active');
    if (activeBiz.length > 0) {
      const idx = node('div', 'coord-index');
      for (const biz of activeBiz) {
        const rollup = businessRollup(biz);
        const urgent = businessUrgentCount(biz, byId);
        const pill = node('button', 'coord-index-pill');
        pill.type = 'button';
        pill.dataset.selectBusiness = biz.id;
        pill.append(
          node('span', 'dot ' + rollup.status + (rollup.status === 'running' ? ' pulse' : '')),
          node('span', 'mono', businessShortCode(biz)),
          node('span', '', biz.title.length > 24 ? biz.title.slice(0, 24) + '…' : biz.title),
        );
        if (urgent > 0) pill.append(node('span', 'coord-pill-flag', urgent + ' 待处理'));
        pill.addEventListener('click', () => { void selectBusinessTask(biz.id); });
        idx.append(pill);
      }
      frag.append(idx);
    }
  }

  const banner = node('div', 'history-banner');
  banner.id = 'history-banner';
  frag.append(banner);

  const itemsHost = node('div', 'stream-items-host');
  itemsHost.id = 'stream-items-host';
  const merged = buildActorStreamItems(actor);
  itemsHost.append(buildActorItemsFragment(merged, actor));
  frag.append(itemsHost);

  const gatesHost = node('div', 'stream-gates-host');
  gatesHost.id = 'stream-gates-host';
  const seenGateKeys = new Set();
  let gateCount = 0;
  if (activeView.kind === 'coordinator') {
    for (const decision of coordOpenDecisions) {
      const key = 'decision:' + decision.id;
      seenGateKeys.add(key);
      gatesHost.append(buildDecisionGate(decision, activeView.projectId));
      gateCount++;
    }
  }
  if (actor) {
    for (const req of pending) {
      const key = 'approval:' + actor.id + ':' + req.id;
      seenGateKeys.add(key);
      gatesHost.append(buildApprovalGate(actor, req));
      gateCount++;
    }
    const ctrl = buildControlGate(actor);
    if (ctrl) {
      if (ctrl.dataset.gateKey) seenGateKeys.add(ctrl.dataset.gateKey);
      gatesHost.append(ctrl);
      gateCount++;
    }
  }
  for (const [key, receipt] of localResolvedGates.entries()) {
    if (seenGateKeys.has(key)) continue;
    if (
      (actor && key.includes(':' + actor.id + ':'))
      || (activeView.kind === 'coordinator' && key.startsWith('decision:') && receipt.projectId === activeView.projectId)
    ) {
      gatesHost.append(buildResolvedReceiptCard(key, receipt));
      gateCount++;
    }
  }
  frag.append(gatesHost);

  if (merged.length === 0 && gateCount === 0) {
    itemsHost.append(node('div', 'empty-stage', detailLoading ? '正在加载执行记录…' : '暂无可见输出记录。'));
  }

  outputEl.replaceChildren(frag);
  streamItemsHostEl = itemsHost;
  historyBannerEl = banner;
  refreshHistoryBanner();
  renderScopeBar(false);
  if (followingBottom) scrollStreamToBottom(false);
}

function createDefaultComposerState() {
  return {
    text: '',
    sending: false,
    error: '',
    mirrorToFeishu: true,
    interruptCurrentTurn: false,
  };
}

function getComposerState(key, create) {
  if (!key) return null;
  let state = composerStates.get(key);
  if (!state && create) {
    state = createDefaultComposerState();
    composerStates.set(key, state);
  }
  return state || null;
}

function pruneComposerState(key) {
  if (!key) return;
  const state = composerStates.get(key);
  if (!state) return;
  if (!state.text && !state.sending && !state.error && state.mirrorToFeishu === true && !state.interruptCurrentTurn) {
    composerStates.delete(key);
  }
}

function syncComposerHeight(input) {
  if (!input || !input.style) return;
  if (!input.value) {
    input.style.height = 'auto';
    return;
  }
  input.style.height = 'auto';
  const nextH = Math.min(input.scrollHeight || 24, 120);
  input.style.height = nextH + 'px';
}

function coordinatorCardForProject(projectId) {
  if (!projectId) return null;
  const proj = projectById(projectId);
  if (!proj?.coordinatorTaskId) return null;
  return taskMap().get(proj.coordinatorTaskId)
    || (actorDetail?.task?.id === proj.coordinatorTaskId ? actorDetail.task : null)
    || null;
}

function hasCoordinatorFeishuGroup(projectId) {
  const coordCard = coordinatorCardForProject(projectId);
  if (!coordCard) return true;
  if (coordCard.chatId === undefined) return true;
  return Boolean(coordCard.chatId);
}

function coordinatorCommandOptions(projectId, businessTaskId) {
  const target = resolveComposerTarget();
  const coordDraftKey = (target.mode === 'coordinator' && target.projectId === projectId && target.draftKey)
    ? target.draftKey
    : (businessTaskId
      ? ('biz:' + businessTaskId)
      : (projectId ? ('coord:' + projectId) : null));
  const state = coordDraftKey ? getComposerState(coordDraftKey, false) : null;
  const mirrorChk = $('mirror-chk');
  const canMirror = projectId ? hasCoordinatorFeishuGroup(projectId) : true;
  const isLiveCoordMatch = Boolean(
    coordDraftKey
    && renderedComposerKey === coordDraftKey
    && target.mode === 'coordinator'
    && target.canMirrorFeishu
    && mirrorChk
  );
  const mirrorToFeishu = !canMirror
    ? false
    : state
      ? state.mirrorToFeishu
      : (isLiveCoordMatch ? Boolean(mirrorChk.checked) : true);
  return {
    mirrorToFeishu,
    interruptCurrentTurn: Boolean(state && state.interruptCurrentTurn),
  };
}

function buildWorkerComposerTarget(opts) {
  const workerId = opts.workerId;
  const workerCard = opts.workerCard || null;
  const workerDisplayName = actorDisplayName(workerId, workerCard?.title, opts.contextWorkers);
  const canMirrorFeishu = false;
  const status = workerCard?.status || '';
  let statusNote = '';
  let statusWarn = false;
  if (status === 'paused') {
    statusNote = '该 Worker 当前已暂停，请先在上方恢复运行后再发追问';
    statusWarn = true;
  } else if (status === 'failed') {
    statusNote = '该 Worker 当前执行失败，请先在上方恢复运行后再发追问';
    statusWarn = true;
  }
  const label = opts.hasOpenDecisions
    ? '直连追问细节 · 不影响待拍板卡片（正式拍板请点上方卡片）'
    : '直连追问细节 · 仅工作台通道';
  return {
    mode: 'worker',
    draftKey: 'actor:' + workerId,
    projectId: opts.projectId || null,
    taskId: workerId,
    businessTaskId: opts.businessTaskId || null,
    workerDisplayName,
    canMirrorFeishu,
    pillLabel: '直发 ' + workerDisplayName,
    label,
    statusNote,
    statusWarn,
    switchCoordAction: opts.switchCoordAction || null,
  };
}

function buildCoordinatorComposerTarget(opts) {
  const canMirrorFeishu = opts.projectId ? hasCoordinatorFeishuGroup(opts.projectId) : true;
  return {
    mode: 'coordinator',
    draftKey: opts.draftKey,
    projectId: opts.projectId || null,
    taskId: null,
    businessTaskId: opts.businessTaskId || null,
    workerDisplayName: '',
    canMirrorFeishu,
    pillLabel: '发给项目协调者',
    label: opts.label,
    statusNote: '',
    statusWarn: false,
    switchCoordAction: null,
  };
}

function resolveComposerTarget() {
  if (!snapshot) {
    return {
      mode: 'none',
      draftKey: null,
      projectId: null,
      taskId: null,
      businessTaskId: null,
      workerDisplayName: '',
      canMirrorFeishu: false,
      pillLabel: '未连接',
      label: '等待连接工作台…',
      statusNote: '',
      statusWarn: false,
      switchCoordAction: null,
    };
  }
  if (activeView?.kind === 'business') {
    const biz = currentBusinessCard();
    const byId = taskMap();
    const contextWorkers = (businessDetail?.workers || biz?.workers || []).map(w => resolveFullWorkerCard(w, byId));
    if (selectedScope && selectedScope !== 'all' && selectedScope !== 'coordinator') {
      const workerId = selectedScope;
      const rawWorker = contextWorkers.find(w => w.id === workerId) || byId.get(workerId) || null;
      const workerCard = rawWorker ? resolveFullWorkerCard(rawWorker, byId) : null;
      const pid = workerCard?.projectId || biz?.projectId || null;
      const hasOpenDecisions = biz ? openDecisionsForBusiness(biz).length > 0 : false;
      return buildWorkerComposerTarget({
        workerId,
        workerCard,
        projectId: pid,
        businessTaskId: biz?.id || activeView.businessTaskId,
        contextWorkers,
        hasOpenDecisions,
        switchCoordAction: { kind: 'scope', label: '切回发给协调者' },
      });
    }
    const draftKey = 'biz:' + activeView.businessTaskId;
    if (biz) {
      return buildCoordinatorComposerTarget({
        draftKey,
        projectId: biz.projectId,
        businessTaskId: biz.id,
        label: '附带当前业务任务上下文 -> 项目协调者 (' + businessShortCode(biz) + ')',
      });
    }
    return buildCoordinatorComposerTarget({
      draftKey,
      projectId: null,
      businessTaskId: activeView.businessTaskId,
      label: '正在加载业务任务上下文…',
    });
  }
  if (activeView?.kind === 'coordinator') {
    const draftKey = 'coord:' + activeView.projectId;
    const proj = projectById(activeView.projectId);
    if (proj) {
      return buildCoordinatorComposerTarget({
        draftKey,
        projectId: proj.id,
        businessTaskId: null,
        label: '直连项目协调者（全局 · ' + proj.name + '）',
      });
    }
    return buildCoordinatorComposerTarget({
      draftKey,
      projectId: null,
      businessTaskId: null,
      label: '正在加载项目协调者…',
    });
  }
  if (activeView?.kind === 'task') {
    const actor = currentActorCard();
    const byId = taskMap();
    if (actor && actor.role === 'coordinator') {
      const pid = actor.projectId || projectFilter || projectsList()[0]?.id || null;
      return buildCoordinatorComposerTarget({
        draftKey: pid ? ('coord:' + pid) : ('actor:' + activeView.taskId),
        projectId: pid,
        businessTaskId: null,
        label: pid ? ('直连项目协调者（全局 · ' + projectName(pid) + '）') : '尚未初始化项目',
      });
    }
    const workerCard = actor ? resolveFullWorkerCard(actor, byId) : null;
    const biz = businessForWorker(activeView.taskId);
    const contextWorkers = biz?.workers ? biz.workers.map(w => resolveFullWorkerCard(w, byId)) : null;
    const pid = workerCard?.projectId || biz?.projectId || null;
    const hasOpenDecisions = biz ? openDecisionsForBusiness(biz).length > 0 : false;
    return buildWorkerComposerTarget({
      workerId: activeView.taskId,
      workerCard,
      projectId: pid,
      businessTaskId: biz?.id || null,
      contextWorkers,
      hasOpenDecisions,
      switchCoordAction: pid ? { kind: 'coordinator', projectId: pid, label: '切到项目协调者' } : null,
    });
  }
  const fallbackProj = (projectFilter ? projectById(projectFilter) : null) || projectsList()[0] || null;
  if (fallbackProj) {
    return buildCoordinatorComposerTarget({
      draftKey: 'coord:' + fallbackProj.id,
      projectId: fallbackProj.id,
      businessTaskId: null,
      label: '直连项目协调者（全局 · ' + fallbackProj.name + '）',
    });
  }
  return {
    mode: 'none',
    draftKey: null,
    projectId: null,
    taskId: null,
    businessTaskId: null,
    workerDisplayName: '',
    canMirrorFeishu: false,
    pillLabel: '未连接',
    label: '尚未初始化项目',
    statusNote: '',
    statusWarn: false,
    switchCoordAction: null,
  };
}

function renderComposer() {
  const box = $('composer-box');
  const input = $('composer-input');
  const sendBtn = $('composer-send');
  const hint = $('composer-scope-hint');
  const feedback = $('composer-feedback');
  const interruptBtn = $('interrupt-toggle');
  const mirrorChk = $('mirror-chk');
  const mirrorWrap = $('mirror-opt-wrap');
  const mirrorLabel = $('mirror-chk-label');
  const targetPill = $('composer-target-pill');
  const switchBtn = $('composer-switch-coord');
  const statusNoteEl = $('composer-status-note');

  const target = resolveComposerTarget();
  const nextKey = target.draftKey;

  if (nextKey !== renderedComposerKey) {
    if (renderedComposerKey && input) {
      const prevState = getComposerState(renderedComposerKey, false);
      if (!prevState?.sending) {
        const domVal = input.value || '';
        if (domVal || prevState) {
          getComposerState(renderedComposerKey, true).text = domVal;
          pruneComposerState(renderedComposerKey);
        }
      }
    }
    renderedComposerKey = nextKey;
    const nextState = getComposerState(nextKey, false);
    if (input) {
      input.value = nextState ? nextState.text : '';
      syncComposerHeight(input);
    }
  } else if (nextKey && input) {
    const curState = getComposerState(nextKey, false);
    if (!curState?.sending) {
      const domVal = input.value || '';
      if (domVal !== (curState?.text || '')) {
        getComposerState(nextKey, true).text = domVal;
        pruneComposerState(nextKey);
      }
    }
  }

  const state = getComposerState(nextKey, false);
  const currentText = input ? String(input.value || '') : (state ? state.text : '');
  const isSending = Boolean(state && state.sending);
  const errorText = state ? state.error : '';
  const interruptOn = Boolean(state && state.interruptCurrentTurn);
  const mirrorChecked = state ? state.mirrorToFeishu : true;
  const canRoute = target.mode === 'worker'
    ? Boolean(target.taskId && target.projectId)
    : (target.mode === 'coordinator' && Boolean(target.projectId));
  const canEdit = isInteractive() && canRoute && !isSending;
  const canSend = canEdit && Boolean(currentText.trim());

  if (targetPill) {
    targetPill.textContent = target.pillLabel;
    targetPill.title = target.pillLabel;
    setClass(targetPill, 'mode-worker', target.mode === 'worker');
    setClass(targetPill, 'mode-coordinator', target.mode !== 'worker');
  }
  if (switchBtn) {
    switchBtn.hidden = !target.switchCoordAction;
    if (target.switchCoordAction) {
      switchBtn.textContent = target.switchCoordAction.label;
    }
  }
  if (hint) {
    hint.textContent = target.label;
    hint.title = target.label;
  }
  if (statusNoteEl) {
    statusNoteEl.textContent = target.statusNote || '';
    statusNoteEl.title = target.statusNote || '';
    setClass(statusNoteEl, 'is-warn', Boolean(target.statusWarn));
  }
  if (input) {
    input.disabled = !canEdit;
    input.placeholder = !isInteractive()
      ? '只读模式 · 无法从工作台发送指令'
      : !canRoute
        ? '尚未初始化项目'
        : target.mode === 'worker'
          ? ('向 ' + target.workerDisplayName + ' 追问细节或补充上下文…（Enter 发送，不影响协调者决策）')
          : target.businessTaskId
            ? '针对当前业务任务向协调者补充说明或调整方向…（Enter 发送）'
            : '向项目协调者发指令、提新需求或查进度…（Enter 发送，⌘K 命令面板）';
  }
  if (sendBtn) {
    sendBtn.disabled = !canSend;
    sendBtn.textContent = isSending ? '发送中…' : '发送';
    const sendTitle = target.mode === 'worker'
      ? ('直发给 ' + target.workerDisplayName)
      : '发送给项目协调者';
    sendBtn.title = sendTitle;
    if (typeof sendBtn.setAttribute === 'function') {
      sendBtn.setAttribute('aria-label', sendTitle);
    }
  }
  if (box) {
    setClass(box, 'mode-worker', target.mode === 'worker');
    setClass(box, 'mode-coordinator', target.mode === 'coordinator');
    setClass(box, 'has-error', Boolean(errorText));
  }
  if (feedback) {
    feedback.hidden = !errorText;
    feedback.textContent = errorText || '';
    setClass(feedback, 'is-error', Boolean(errorText));
  }
  if (target.mode === 'worker') {
    if (mirrorWrap) {
      mirrorWrap.hidden = true;
      mirrorWrap.title = '';
    }
    if (mirrorChk) {
      mirrorChk.disabled = true;
      mirrorChk.checked = false;
    }
    setClass(mirrorWrap, 'is-disabled', true);
    if (mirrorLabel) {
      mirrorLabel.textContent = '';
    }
  } else {
    if (mirrorWrap) mirrorWrap.hidden = false;
    if (mirrorChk) {
      if (!target.canMirrorFeishu) {
        mirrorChk.disabled = true;
        mirrorChk.checked = false;
        setClass(mirrorWrap, 'is-disabled', true);
        if (mirrorLabel) {
          mirrorLabel.textContent = '未绑定飞书群 · 仅工作台直连';
        }
        if (mirrorWrap) {
          mirrorWrap.title = '当前目标未绑定飞书群，仅通过工作台直连';
        }
      } else {
        mirrorChk.disabled = !canEdit;
        mirrorChk.checked = mirrorChecked;
        setClass(mirrorWrap, 'is-disabled', !canEdit);
        if (mirrorLabel) {
          mirrorLabel.textContent = '同步飞书群';
        }
        if (mirrorWrap) {
          mirrorWrap.title = '勾选后将消息同步到项目协调群';
        }
      }
    }
  }
  if (interruptBtn) {
    interruptBtn.disabled = !canEdit;
    interruptBtn.textContent = interruptOn ? '忙碌: 打断当前回合' : '忙碌: 排队';
    setClass(interruptBtn, 'active', interruptOn);
    if (typeof interruptBtn.setAttribute === 'function') {
      interruptBtn.setAttribute('aria-pressed', String(interruptOn));
    }
  }
}

async function submitComposer() {
  const input = $('composer-input');
  const target = resolveComposerTarget();
  const draftKey = target.draftKey;
  const canRoute = target.mode === 'worker'
    ? Boolean(target.taskId && target.projectId)
    : (target.mode === 'coordinator' && Boolean(target.projectId));
  if (!isInteractive() || !canRoute || !draftKey || !input) return;

  const state = getComposerState(draftKey, true);
  if (state.sending) return;
  if (renderedComposerKey === draftKey) {
    state.text = input.value || '';
  }
  const text = (state.text || '').trim();
  if (!text) return;

  const isWorkerTarget = target.mode === 'worker';
  const mirrorChk = $('mirror-chk');
  let mirrorToFeishu = false;
  if (!isWorkerTarget && target.canMirrorFeishu) {
    mirrorToFeishu = (renderedComposerKey === draftKey && mirrorChk)
      ? Boolean(mirrorChk.checked)
      : state.mirrorToFeishu;
    state.mirrorToFeishu = mirrorToFeishu;
  }
  const interruptOn = Boolean(state.interruptCurrentTurn);
  const submittedViewCacheKey = currentViewCacheKey();
  const submittedScope = activeView?.kind === 'business' ? selectedScope : null;
  const affectedKeys = new Set();
  if (submittedViewCacheKey) affectedKeys.add(submittedViewCacheKey);
  if (isWorkerTarget && target.taskId) {
    affectedKeys.add('actor:' + target.taskId);
    const linkedBizId = target.businessTaskId || businessForWorker(target.taskId)?.id || null;
    if (linkedBizId) affectedKeys.add('biz:' + linkedBizId);
  } else if (!isWorkerTarget) {
    if (target.businessTaskId) affectedKeys.add('biz:' + target.businessTaskId);
    const coordTaskId = projectById(target.projectId)?.coordinatorTaskId || null;
    if (coordTaskId) affectedKeys.add('actor:' + coordTaskId);
  }
  const endpoint = isWorkerTarget
    ? ('/api/tasks/' + encodeURIComponent(target.taskId) + '/messages')
    : ('/api/projects/' + encodeURIComponent(target.projectId) + '/messages');
  const idempotencyPrefix = isWorkerTarget ? 'wmsg' : 'msg';
  const payload = {
    text,
    mirrorToFeishu,
    interruptCurrentTurn: interruptOn,
  };
  if (!isWorkerTarget && target.businessTaskId) {
    payload.businessTaskId = target.businessTaskId;
  }

  state.sending = true;
  state.error = '';
  renderComposer();
  try {
    const res = await postJson(endpoint, payload, idempotencyPrefix);
    if (res.ok) {
      state.text = '';
      state.error = '';
      state.sending = false;
      const stillOnTarget = renderedComposerKey === draftKey;
      if (stillOnTarget) {
        input.value = '';
        syncComposerHeight(input);
      }
      pruneComposerState(draftKey);
      renderComposer();

      const interrupted = Boolean(res.data?.interrupted);
      const mirrored = Boolean(res.data?.mirrored);
      let toastMsg;
      if (isWorkerTarget) {
        toastMsg = interrupted
          ? ('已打断当前回合并直发给 ' + target.workerDisplayName)
          : ('已直发给 ' + target.workerDisplayName);
      } else {
        toastMsg = interrupted
          ? (mirrored ? '已打断当前回合并同步至飞书群' : '已打断当前回合并发送')
          : (mirrored ? '已发送给协调者并同步至飞书群' : '已发送给协调者');
      }
      showToast(stillOnTarget ? toastMsg : ('后台发送完成 · ' + toastMsg));

      for (const key of affectedKeys) {
        invalidateViewCache(key);
      }
      const curKey = currentViewCacheKey();
      const sameViewAndScope = curKey === submittedViewCacheKey
        && (activeView?.kind !== 'business' || selectedScope === submittedScope);
      if (curKey && affectedKeys.has(curKey)) {
        await refreshActiveAfterWrite();
        if (
          sameViewAndScope
          && currentViewCacheKey() === submittedViewCacheKey
          && (activeView?.kind !== 'business' || selectedScope === submittedScope)
        ) {
          scrollStreamToBottom(false);
        }
      } else {
        snapshotEtag = '';
        void refresh();
      }
    } else {
      const errMsg = (res.data && res.data.error) || ('发送失败 · HTTP ' + res.status);
      state.sending = false;
      state.error = errMsg;
      renderComposer();
      showToast(renderedComposerKey === draftKey ? errMsg : ('后台发送失败：' + errMsg));
    }
  } catch (error) {
    const errMsg = '发送失败：' + (error?.message || String(error));
    state.sending = false;
    state.error = errMsg;
    renderComposer();
    showToast(renderedComposerKey === draftKey ? errMsg : ('后台' + errMsg));
  } finally {
    if (state.sending) {
      state.sending = false;
      renderComposer();
    }
  }
}

function openInspector() {
  inspectorOpen = true;
  renderInspector();
}

function closeInspector() {
  inspectorOpen = false;
  renderInspector();
}

function buildMetaDl(pairs) {
  const dl = node('dl', 'ins-dl');
  for (const [label, value, href] of pairs) {
    dl.append(node('dt', '', label));
    const dd = node('dd', '');
    const safe = href ? safeHttpUrl(href) : null;
    if (safe) {
      const a = node('a', '', value || safe);
      a.href = safe;
      a.target = '_blank';
      a.rel = 'noreferrer';
      dd.append(a);
    } else {
      dd.textContent = value ?? '—';
    }
    dl.append(dd);
  }
  return dl;
}

function renderInspector() {
  const mask = $('ins-mask');
  const panel = $('inspector');
  const titleEl = $('ins-title');
  const body = $('ins-body');
  if (mask) mask.hidden = !inspectorOpen;
  if (panel) panel.hidden = !inspectorOpen;
  if (!inspectorOpen || !body) return;

  const frag = document.createDocumentFragment();
  const byId = taskMap();
  const isBiz = activeView?.kind === 'business';
  const biz = isBiz ? currentBusinessCard() : null;
  let focusActor = null;
  if (isBiz) {
    if (selectedScope === 'coordinator') {
      focusActor = businessDetail?.coordinator || (biz?.owner?.taskId ? byId.get(biz.owner.taskId) : null);
    } else if (selectedScope !== 'all') {
      focusActor = (businessDetail?.workers || []).find(w => w.id === selectedScope) || byId.get(selectedScope) || null;
    }
  } else {
    focusActor = currentActorCard();
  }

  if (titleEl) {
    titleEl.textContent = focusActor
      ? ('透视 · ' + (focusActor.title || focusActor.id))
      : biz
        ? ('透视 · ' + businessShortCode(biz))
        : '底层透视与投递审计';
  }

  const insNowMs = currentLiveNowMs();
  const stateSec = node('section', 'ins-section');
  stateSec.append(node('div', 'ins-sec-title', '底层三态与执行身份'));
  if (biz && !focusActor) {
    const srcUrl = biz.source?.kind === 'issue' ? safeHttpUrl(biz.source.url) : null;
    stateSec.append(buildMetaDl([
      ['业务任务', biz.id],
      ['生命周期', biz.lifecycle.kind + (biz.lifecycle.kind === 'historical' ? (' · ' + biz.lifecycle.outcome) : '') + ' (v' + biz.version + ')'],
      ['聚合状态', businessRollup(biz).status + ' · ' + (businessRollup(biz).subLabel || '—')],
      ['关联成员', (biz.workers || []).length + ' workers'],
      ...(srcUrl ? [['外部来源', srcUrl, srcUrl]] : []),
    ]));
    for (const w of businessDetail?.workers || biz.workers || []) {
      const full = resolveFullWorkerCard(w, byId);
      const nodeInfo = resolveWorkerNodeInfo(full);
      const comp = full.formalCompletion || (full.lifecycle?.kind === 'completed' ? full.lifecycle.outcome : 'open');
      const wPlan = resolveActorPlan(full, insNowMs);
      const wPlanSummary = wPlan
        ? (wPlan.completedCount + '/' + wPlan.totalCount + (wPlan.currentStepTitle ? (' · 当前步骤 ' + wPlan.currentStepTitle) : (wPlan.isAllCompleted ? ' · 全部完成' : '')))
        : null;
      stateSec.append(buildMetaDl([
        ['Worker', (full.title || full.id) + ' (' + full.id + ')'],
        ...(nodeInfo ? [['运行节点', nodeInfo.summary]] : []),
        ['执行身份', actorExecutionIdentityText(full) || '—'],
        ['底层三态', (full.status || '—') + ' / ' + (full.executionStatus || '—') + ' / ' + comp],
        ...(wPlanSummary ? [['任务步骤', wPlanSummary]] : []),
        ['Thread', full.threadId || '—'],
      ]));
    }
  } else if (focusActor) {
    const fullFocus = resolveFullWorkerCard(focusActor, byId) || focusActor;
    const nodeInfo = resolveWorkerNodeInfo(fullFocus);
    const comp = fullFocus.formalCompletion || (fullFocus.lifecycle?.kind === 'completed' ? fullFocus.lifecycle.outcome : 'open');
    const srcUrl = safeHttpUrl(fullFocus.sourceUrl);
    const focusPlan = resolveActorPlan(fullFocus, insNowMs);
    const focusPlanSummary = focusPlan
      ? (focusPlan.completedCount + '/' + focusPlan.totalCount + (focusPlan.currentStepTitle ? (' · 当前步骤 ' + focusPlan.currentStepTitle) : (focusPlan.isAllCompleted ? ' · 全部完成' : '')))
      : null;
    stateSec.append(buildMetaDl([
      ['Actor ID', fullFocus.id],
      ['任务状态', RAW_TASK_LABELS[fullFocus.status] || fullFocus.status || '—'],
      ['执行状态', RAW_EXEC_LABELS[fullFocus.executionStatus] || fullFocus.executionStatus || '—'],
      ['正式完工', RAW_COMP_LABELS[comp] || comp],
      ...(nodeInfo ? [['运行节点', nodeInfo.summary]] : []),
      ['执行身份', actorExecutionIdentityText(fullFocus) || '—'],
      ...(focusPlanSummary ? [['任务步骤', focusPlanSummary]] : []),
      ['Thread ID', fullFocus.threadId || '—'],
      ['Turn ID', fullFocus.turnId || '—'],
      ...(fullFocus.role === 'coordinator'
        ? [['项目飞书群', fullFocus.chatId || '未绑定']]
        : (fullFocus.chatId ? [['历史飞书群 ID', fullFocus.chatId]] : [])),
      ...(srcUrl ? [['外部来源', srcUrl, srcUrl]] : []),
    ]));
  } else {
    stateSec.append(node('p', 'ins-note', '未选中具体任务或执行者'));
  }
  frag.append(stateSec);

  const watchdogEntries = [];
  if (focusActor) {
    const fullFocus = resolveFullWorkerCard(focusActor, byId) || focusActor;
    const st = resolveActorStall(fullFocus, insNowMs);
    if (st) watchdogEntries.push({ actorTitle: fullFocus.title || fullFocus.id, stall: st, showActorName: false });
  } else if (biz) {
    for (const w of businessDetail?.workers || biz.workers || []) {
      const full = resolveFullWorkerCard(w, byId);
      const st = resolveActorStall(full, insNowMs);
      if (st) watchdogEntries.push({ actorTitle: full.title || full.id, stall: st, showActorName: true });
    }
  }
  if (watchdogEntries.length > 0) {
    const wdSec = node('section', 'ins-section');
    wdSec.append(node('div', 'ins-sec-title', '无进展看门狗（Watchdog）'));
    for (const entry of watchdogEntries) {
      const st = entry.stall;
      const card = node('div', 'ins-stall-card' + (st.isHard ? ' hard' : ''));
      const head = node('div', 'ins-stall-head');
      const kindText = st.kind === 'stuck_tool' ? '工具调用未结束' : '无活动输出';
      const headLeft = (entry.showActorName ? (entry.actorTitle + ' · ') : '') + st.label + ' · ' + kindText;
      const headRight = st.interruptedAt ? ('中断于 ' + formatClock(st.interruptedAt)) : ('持续 ' + st.durationText);
      head.append(node('span', '', headLeft), node('span', 'tnum', headRight));
      const detailLines = [];
      if (st.stuckTool) {
        detailLines.push('未结束工具：' + st.stuckTool.label + (st.stuckTool.text ? (' — ' + st.stuckTool.text) : ''));
      }
      if (st.lastActivityAt) {
        detailLines.push('最近活动时间：' + formatClock(st.lastActivityAt));
      }
      if (st.detail) {
        detailLines.push(st.detail);
      }
      card.append(head, node('div', 'ins-stall-detail', detailLines.join('\n')));
      wdSec.append(card);
    }
    frag.append(wdSec);
  }

  const audit = isBiz ? businessDetail?.deliveryAudit : actorDetail?.deliveryAudit;
  const auditSec = node('section', 'ins-section');
  auditSec.append(node('div', 'ins-sec-title', '通道投递审计'));
  const filteredNoGroup = audit?.filteredNoGroupCount ?? (focusActor?.filteredOutboxCount ?? 0);
  const retiredBinding = audit?.retiredBindingCount ?? 0;
  const uncertainBarrier = audit?.uncertainBarrierCount ?? (focusActor?.uncertainBarrierCount ?? 0);
  const failedCount = audit?.failedCount ?? (focusActor?.failedInputCount ?? 0);

  const grid = node('div', 'audit-grid');
  const addCell = (num, label, isErr) => {
    const cell = node('div', 'audit-cell');
    cell.append(node('div', 'audit-num tnum' + (isErr ? ' err' : ''), String(num)), node('div', 'audit-lbl', label));
    grid.append(cell);
  };
  addCell(filteredNoGroup, '按规则静默过滤', false);
  addCell(retiredBinding, '旧群/过期绑定', false);
  addCell(uncertainBarrier, '未确认投递屏障', uncertainBarrier > 0);
  addCell(failedCount, '真实投递异常', failedCount > 0);
  auditSec.append(grid, node('p', 'ins-note', '无群历史消息按规则静默，非丢消息。'));

  const auditItems = (audit?.items || []).slice(0, 20);
  if (auditItems.length > 0) {
    const list = node('div', 'audit-list');
    for (const item of auditItems) {
      const row = node('div', 'audit-item');
      const head = node('div', 'audit-item-head');
      head.append(
        node('span', '', (item.direction === 'in' ? '入站' : '出站') + ' · ' + (DISPOSITION_LABELS[item.disposition] || item.disposition)),
        node('span', 'tnum', formatClock(item.createdAt)),
      );
      const bodyText = (item.reason ? item.reason + ' · ' : '') + (item.textPreview || '');
      row.append(head, node('div', 'audit-item-body', bodyText));
      list.append(row);
    }
    auditSec.append(list);
  }
  frag.append(auditSec);

  const inspectorDecisions = isBiz
    ? (Array.isArray(businessDetail?.decisions) ? businessDetail.decisions : (biz?.openDecisions || []))
    : (Array.isArray(actorDetail?.decisions)
      ? actorDetail.decisions
      : (focusActor?.openDecisions?.length
        ? focusActor.openDecisions
        : (activeView?.kind === 'coordinator' ? (snapshot?.decisions || []).filter(d => d.projectId === activeView.projectId) : [])));
  if (inspectorDecisions.length > 0) {
    const decSec = node('section', 'ins-section');
    decSec.append(node('div', 'ins-sec-title', '拍板记录 (' + inspectorDecisions.length + ')'));
    const decList = node('div', 'audit-list');
    const decStatusLabels = { open: '待拍板', resolved: '已拍板', dismissed: '已关闭' };
    for (const d of inspectorDecisions) {
      const row = node('div', 'audit-item');
      const head = node('div', 'audit-item-head');
      head.append(
        node('span', '', (decStatusLabels[d.status] || d.status) + ' · ' + d.title),
        node('span', 'tnum', formatClock(d.updatedAt || d.createdAt)),
      );
      const detailParts = [];
      if (d.resolution?.kind === 'resolved') {
        if (d.resolution.selectedOptionLabel || d.resolution.selectedOptionId) {
          detailParts.push('方案：' + (d.resolution.selectedOptionLabel || d.resolution.selectedOptionId));
          if (d.resolution.note) detailParts.push(d.resolution.note);
        } else if (d.resolution.note) {
          detailParts.push('自定义方案：' + d.resolution.note);
        }
      } else if (d.resolution?.kind === 'dismissed') {
        detailParts.push('原因：' + (d.resolution.reason || '已关闭'));
      } else if (d.summary) {
        detailParts.push(d.summary);
      }
      row.append(head, node('div', 'audit-item-body', detailParts.join(' · ') || '—'));
      decList.append(row);
    }
    decSec.append(decList);
    frag.append(decSec);
  }

  if (isInteractive() && (focusActor || biz)) {
    const ctrlSec = node('section', 'ins-section');
    ctrlSec.append(node('div', 'ins-sec-title', '控制操作'));
    const actions = node('div', 'ins-actions');
    if (focusActor) {
      const pauseBtn = node('button', 'btn-ghost', '暂停执行');
      pauseBtn.type = 'button';
      pauseBtn.disabled = focusActor.status === 'paused';
      pauseBtn.addEventListener('click', () => {
        void submitActorControl(focusActor.id, 'pause', '', 'control:' + focusActor.id + ':pause', '暂停执行 · ' + (focusActor.title || focusActor.id));
      });
      const resumeBtn = node('button', 'btn-ghost', '恢复执行');
      resumeBtn.type = 'button';
      resumeBtn.disabled = focusActor.status === 'running';
      resumeBtn.addEventListener('click', () => {
        void submitActorControl(focusActor.id, 'resume', '', 'control:' + focusActor.id + ':resume', '恢复执行 · ' + (focusActor.title || focusActor.id));
      });
      const releaseBtn = node('button', 'btn-ghost', '释放屏障');
      releaseBtn.type = 'button';
      releaseBtn.disabled = (focusActor.uncertainBarrierCount || 0) === 0;
      releaseBtn.addEventListener('click', () => {
        void submitActorControl(focusActor.id, 'release_uncertain', '', 'control:' + focusActor.id + ':release_uncertain', '释放屏障 · ' + (focusActor.title || focusActor.id));
      });
      actions.append(pauseBtn, resumeBtn, releaseBtn);
    }
    if (biz) {
      if (biz.lifecycle.kind === 'active') {
        const delivBtn = node('button', 'btn-cta', '标记已交付');
        delivBtn.type = 'button';
        delivBtn.addEventListener('click', () => {
          void submitBusinessLifecycle(biz, { kind: 'historical', outcome: 'delivered', summary: '工作台标记已交付：' + biz.title }, 'biz-lifecycle:' + biz.id + ':v' + biz.version, '标记已交付');
        });
        const termBtn = node('button', 'btn-ghost danger', '终止任务');
        termBtn.type = 'button';
        termBtn.addEventListener('click', () => {
          void submitBusinessLifecycle(biz, { kind: 'historical', outcome: 'terminated', summary: '工作台终止任务：' + biz.title }, 'biz-lifecycle:' + biz.id + ':v' + biz.version, '终止任务');
        });
        actions.append(delivBtn, termBtn);
      } else {
        const reopenBtn = node('button', 'btn-cta', '重新激活');
        reopenBtn.type = 'button';
        reopenBtn.addEventListener('click', () => {
          void submitBusinessLifecycle(biz, { kind: 'active', summary: '工作台重新激活：' + biz.title }, 'biz-lifecycle:' + biz.id + ':v' + biz.version, '重新激活');
        });
        actions.append(reopenBtn);
      }
    }
    ctrlSec.append(actions);
    frag.append(ctrlSec);
  }

  const diagSec = node('section', 'ins-section');
  const diags = !isBiz && actorDetail?.diagnostics?.length ? actorDetail.diagnostics : (snapshot?.diagnostics || []);
  diagSec.append(node('div', 'ins-sec-title', '诊断与运行心跳 (' + diags.length + ')'));
  const rt = snapshot?.runtime;
  const now = snapshot ? snapshot.now + Math.max(0, Date.now() - snapshotReceivedAt) : Date.now();
  const age = rt ? Math.max(0, now - rt.lastSeenAt) : null;
  diagSec.append(buildMetaDl([
    ['Runtime', rt ? (rt.status + ' · PID ' + rt.pid) : '未检测到'],
    ['心跳延迟', age !== null ? formatDurationMs(age) : '—'],
    ['数据目录', snapshot?.dataDir || '—'],
  ]));
  if (diags.length > 0) {
    for (const d of diags.slice(-15).reverse()) {
      diagSec.append(node('div', 'diag-item', formatClock(d.createdAt) + ' [' + (d.scope || 'runtime') + ']\n' + (d.message || '')));
    }
  } else {
    diagSec.append(node('p', 'ins-note', '无诊断异常'));
  }
  frag.append(diagSec);

  body.replaceChildren(frag);
}

function buildBaseCommands() {
  const byId = taskMap();
  const cmds = [];
  for (const project of projectsList()) {
    cmds.push({
      group: '导航',
      title: '切换到：项目协调者 · ' + project.name,
      sub: 'coordinator',
      keywords: project.id + ' ' + project.name + ' ' + project.coordinatorTaskId,
      run: () => { void selectCoordinator(project.id); },
    });
  }
  const urgentTargets = listUrgentTargets();
  const urgentTotal = countUniqueUrgentTotal();
  if (urgentTargets.length > 0) {
    cmds.push({
      group: '导航',
      title: '跳到下一个待处理项 (' + urgentTotal + ')',
      sub: 'urgent',
      keywords: 'gate approval barrier decision 审批 屏障 待处理 拍板 决策',
      run: jumpNextUrgentGate,
    });
  }
  for (const d of collectOpenDecisions()) {
    const linkedBiz = d.businessTaskId ? businessById(d.businessTaskId) : null;
    cmds.push({
      group: '待你拍板',
      title: d.title,
      sub: linkedBiz ? businessShortCode(linkedBiz) : projectName(d.projectId),
      keywords: [
        d.id,
        d.summary || '',
        projectName(d.projectId),
        linkedBiz ? businessShortCode(linkedBiz) : '',
        linkedBiz ? linkedBiz.title : '',
        'decision 拍板 决策',
      ].filter(Boolean).join(' '),
      run: () => {
        if (linkedBiz) void selectBusinessTask(linkedBiz.id);
        else void selectCoordinator(d.projectId);
      },
    });
  }
  for (const biz of businessTasksList()) {
    const rollup = businessRollup(biz);
    const workerKeys = (biz.workers || []).map(w => {
      const full = resolveFullWorkerCard(w, byId);
      const ex = full.execution;
      const ni = resolveWorkerNodeInfo(full);
      const route = actorExecutionRouteLabel(full);
      return [full.id, full.title, ex?.backend || full.threadBackend, ex?.node, full.threadNode, ni?.node, ni?.label, route, ex?.model].filter(Boolean).join(' ');
    }).join(' ');
    cmds.push({
      group: '业务任务',
      title: businessShortCode(biz) + ' · ' + biz.title,
      sub: rollup.subLabel || rollup.status,
      keywords: [biz.id, biz.project?.name || projectName(biz.projectId), businessSourceLabel(biz.source), workerKeys].join(' '),
      run: () => { void selectBusinessTask(biz.id); },
    });
  }
  for (const worker of unassociatedWorkersList()) {
    const op = fallbackActorOperational(worker);
    const ex = worker.execution;
    const ni = resolveWorkerNodeInfo(worker);
    const route = actorExecutionRouteLabel(worker);
    cmds.push({
      group: '独立执行者',
      title: worker.title || worker.id,
      sub: route || op.subLabel,
      keywords: [worker.id, projectName(worker.projectId), ex?.backend || worker.threadBackend, ex?.node, worker.threadNode, ni?.node, ni?.label, route, ex?.model].filter(Boolean).join(' '),
      run: () => { void selectTask(worker.id); },
    });
  }
  for (const option of [
    { key: 'dark', title: '切换为暖炭阅读主题 (Warm Dark)', keywords: 'dark warm 暖炭 深色 暗黑 主题' },
    { key: 'graphite', title: '切换为柔雾石墨主题 (Graphite)', keywords: 'dark graphite 柔雾 石墨 深色 暗黑 主题' },
    { key: 'light', title: '切换为极简浅色主题 (Light)', keywords: 'light 浅色 主题' },
  ]) {
    if (option.key === theme) continue;
    cmds.push({
      group: '视图与操作',
      title: option.title,
      sub: 'theme',
      keywords: option.keywords,
      run: () => { setTheme(option.key); },
    });
  }
  cmds.push(
    {
      group: '视图与操作',
      title: expandAllTools ? '收起全部工具详情' : '展开全部工具详情',
      sub: 'tools',
      keywords: 'expand collapse 工具',
      run: toggleExpandAllTools,
    },
    {
      group: '视图与操作',
      title: archivedOpen ? '隐藏已归档任务' : '显示已归档任务',
      sub: 'archived',
      keywords: '归档 历史',
      run: () => { archivedOpen = !archivedOpen; renderSidebar(true); },
    },
    {
      group: '视图与操作',
      title: sidebarHidden ? '展开左侧导航栏' : '收起左侧导航栏',
      sub: '[',
      keywords: 'sidebar 侧栏',
      run: toggleSidebar,
    },
    {
      group: '视图与操作',
      title: inspectorOpen ? '关闭底层技术透视抽屉' : '打开底层技术透视抽屉',
      sub: 'inspector',
      keywords: 'audit 审计 透视 诊断',
      run: () => { if (inspectorOpen) closeInspector(); else openInspector(); },
    },
  );
  for (const c of cmds) {
    c._search = (c.title + ' ' + c.sub + ' ' + c.group + ' ' + (c.keywords || '')).toLowerCase();
  }
  return cmds;
}

function getCommands() {
  const cmds = cachedCmdkCommands || (cachedCmdkCommands = buildBaseCommands());
  const q = cmdkQuery.trim().toLowerCase();
  if (!q) return cmds;
  return cmds.filter(c => c._search.includes(q));
}

function renderCmdk() {
  const mask = $('cmdk-mask');
  const modal = $('cmdk-modal');
  const listEl = $('cmdk-list');
  if (mask) mask.hidden = !cmdkOpen;
  if (modal) modal.hidden = !cmdkOpen;
  if (!cmdkOpen || !listEl) return;

  const list = getCommands();
  const visible = list.length > CMDK_RENDER_LIMIT ? list.slice(0, CMDK_RENDER_LIMIT) : list;
  if (cmdkIndex >= visible.length) cmdkIndex = 0;

  const frag = document.createDocumentFragment();
  if (!visible.length) {
    frag.append(node('div', 'cmdk-empty', '无匹配命令或任务'));
  } else {
    let lastGroup = '';
    visible.forEach((cmd, idx) => {
      if (cmd.group !== lastGroup) {
        lastGroup = cmd.group;
        frag.append(node('div', 'cmdk-group', cmd.group));
      }
      const btn = node('button', 'cmdk-item' + (idx === cmdkIndex ? ' active' : ''));
      btn.type = 'button';
      btn.dataset.cmdIdx = String(idx);
      const left = node('span', 'cmdk-item-left');
      left.append(node('span', 'cmdk-item-title', cmd.title));
      btn.append(left, node('span', 'cmdk-item-sub', cmd.sub));
      btn.addEventListener('click', () => {
        closeCmdk();
        cmd.run();
      });
      frag.append(btn);
    });
    if (list.length > visible.length) {
      frag.append(node('div', 'cmdk-empty', '还有 ' + (list.length - visible.length) + ' 条结果，请输入关键词进一步筛选'));
    }
  }
  listEl.replaceChildren(frag);
}

function openCmdk() {
  cmdkOpen = true;
  cmdkQuery = '';
  cmdkIndex = 0;
  cachedCmdkCommands = buildBaseCommands();
  const input = $('cmdk-input');
  if (input) input.value = '';
  renderCmdk();
  if (input && typeof input.focus === 'function') input.focus();
}

function closeCmdk() {
  cmdkOpen = false;
  cachedCmdkCommands = null;
  renderCmdk();
}

function toggleSidebar() {
  sidebarHidden = !sidebarHidden;
  const shell = $('shell');
  setClass(shell, 'sidebar-hidden', sidebarHidden);
  setClass(shell, 'sidebar-open-mobile', !sidebarHidden);
}

function toggleExpandAllTools() {
  expandAllTools = !expandAllTools;
  openToolKeys.clear();
  closedToolKeys.clear();
  cachedCmdkCommands = null;
  renderTopbar(true);
  const outputEl = $('output');
  if (outputEl && typeof outputEl.querySelectorAll === 'function') {
    const groups = outputEl.querySelectorAll('.tool-group');
    if (groups.length > 0) {
      for (const group of groups) {
        if (expandAllTools) ensureToolGroupMounted(group);
        group.open = expandAllTools;
        if (typeof group.__updateLabel === 'function') group.__updateLabel();
        if (typeof group.querySelectorAll === 'function') {
          for (const item of group.querySelectorAll('.tool-item')) {
            item.open = expandAllTools;
          }
        }
      }
      return;
    }
  }
  renderStream(true);
}

function jumpNextUrgentGate() {
  const targets = listUrgentTargets();
  if (!targets.length) {
    showToast('当前无待处理项');
    return;
  }
  const first = targets[0];
  if (first.kind === 'business') {
    void selectBusinessTask(first.id);
  } else if (first.kind === 'coordinator') {
    void selectCoordinator(first.id);
  } else {
    void selectTask(first.id);
  }
}

function scrollStreamToBottom(smooth) {
  const scroller = $('stream-scroll');
  if (!scroller) return;
  programmaticScroll = true;
  const top = scroller.scrollHeight || 0;
  if (smooth && typeof scroller.scrollTo === 'function') {
    scroller.scrollTo({ top, behavior: 'smooth' });
  } else {
    scroller.scrollTop = top;
  }
  followingBottom = true;
  unreadCount = 0;
  updateFollowUI();
  programmaticScroll = false;
}

function closeActiveStream() {
  if (stream) {
    stream.close();
    stream = null;
  }
  streamState = 'idle';
}

function abortDetailRequests() {
  if (detailAbortController) {
    try { detailAbortController.abort(); } catch {}
    detailAbortController = null;
  }
  if (historyAbortController) {
    try { historyAbortController.abort(); } catch {}
    historyAbortController = null;
  }
  historyLoading = false;
}

function createAbortSignal(kind) {
  if (typeof AbortController !== 'function') return undefined;
  const ctrl = new AbortController();
  if (kind === 'history') {
    if (historyAbortController) {
      try { historyAbortController.abort(); } catch {}
    }
    historyAbortController = ctrl;
  } else {
    if (detailAbortController) {
      try { detailAbortController.abort(); } catch {}
    }
    detailAbortController = ctrl;
  }
  return ctrl.signal;
}

function isAbortError(error) {
  return Boolean(error && (error.name === 'AbortError' || error.code === 20));
}

function currentViewCacheKey() {
  if (!activeView) return null;
  return activeView.kind === 'business'
    ? ('biz:' + activeView.businessTaskId)
    : ('actor:' + activeView.taskId);
}

function invalidateViewCache(key) {
  if (key) viewDetailCache.delete(key);
}

function saveCurrentViewToCache() {
  const key = currentViewCacheKey();
  if (!key) return;
  const scroller = $('stream-scroll');
  if (activeView.kind === 'business') {
    if (!businessDetail || businessDetail.businessTask?.id !== activeView.businessTaskId) return;
    viewDetailCache.delete(key);
    viewDetailCache.set(key, {
      kind: 'business',
      detail: businessDetail,
      timeline: businessTimeline.slice(),
      cursor: activeCursor,
      historyHasMore,
      historyNextCursor,
      loadedHistoryPages,
      scrollTop: scroller ? (scroller.scrollTop || 0) : 0,
      followingBottom,
      openToolKeys: new Set(openToolKeys),
      closedToolKeys: new Set(closedToolKeys),
    });
  } else {
    if (!actorDetail || actorDetail.task?.id !== activeView.taskId) return;
    viewDetailCache.delete(key);
    viewDetailCache.set(key, {
      kind: 'actor',
      threadId: actorDetail.threadId ?? null,
      detail: actorDetail,
      events: actorEvents.slice(),
      cursor: activeCursor,
      historyHasMore,
      historyNextCursor,
      loadedHistoryPages,
      scrollTop: scroller ? (scroller.scrollTop || 0) : 0,
      followingBottom,
      openToolKeys: new Set(openToolKeys),
      closedToolKeys: new Set(closedToolKeys),
    });
  }
  while (viewDetailCache.size > DETAIL_CACHE_LIMIT) {
    const oldest = viewDetailCache.keys().next().value;
    if (oldest !== undefined) viewDetailCache.delete(oldest);
    else break;
  }
}

function cancelPendingLiveFlush() {
  pendingLiveActorEvents = [];
  pendingLiveBusinessEvents = [];
  if (liveFlushRafId && typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
    window.cancelAnimationFrame(liveFlushRafId);
  }
  liveFlushRafId = 0;
}

function scheduleDetailRetry() {
  needsDetail = true;
  detailRetryAt = Date.now() + detailRetryDelay;
  detailRetryDelay = Math.min(detailRetryDelay * 2, RETRY_MAX_MS);
}

function resetViewStateForSwitch() {
  closeActiveStream();
  abortDetailRequests();
  cancelPendingLiveFlush();
  actorDetail = null;
  actorEvents = [];
  actorEventIndexById = new Map();
  businessDetail = null;
  businessTimeline = [];
  businessTimelineIndexById = new Map();
  activeCursor = '';
  detailLoading = false;
  needsDetail = false;
  detailRetryDelay = RETRY_BASE_MS;
  historyHasMore = false;
  historyNextCursor = null;
  historyLoading = false;
  historyError = '';
  loadedHistoryPages = 0;
  noticeMessage = '';
  noticeRight = '';
  followingBottom = true;
  unreadCount = 0;
  openToolKeys.clear();
  closedToolKeys.clear();
  localResolvedGates.clear();
  liveNarrativeNodes.clear();
  streamItemsHostEl = null;
  historyBannerEl = null;
  ++streamRevision;
  streamRenderKey = null;
  scopeRenderKey = null;
  todoDockRenderKey = null;
  topbarRenderKey = null;
  renderTodoDock(false);
}

function patchNarrativeNodeInPlace(paraEl, ev, isLive) {
  appendFormattedText(paraEl, ev.text);
  const isDelta = ev.eventKind === 'agent_delta' || ev.kind === 'agent_delta' || ev.eventKind === 'agent_start' || ev.kind === 'agent_start';
  if (isDelta && isLive) {
    paraEl.append(node('span', 'cursor-blink'));
  }
}

function canUseDomNode(el) {
  if (!el) return false;
  if ('isConnected' in el) return Boolean(el.isConnected);
  return true;
}

function lastChildElement(container) {
  if (!container) return null;
  if (container.lastElementChild) return container.lastElementChild;
  const kids = container.childNodes;
  return kids && kids.length > 0 ? kids[kids.length - 1] : null;
}

function tryPatchActorEventInPlace(ev) {
  const actor = currentActorCard();
  const actorLive = Boolean(actor && (actor.status === 'running' || actor.executionStatus === 'running'));
  const existingNode = liveNarrativeNodes.get(ev.id);
  if (existingNode && canUseDomNode(existingNode) && (ev.type === 'NARRATIVE' || ev.type === 'OUTPUT')) {
    patchNarrativeNodeInPlace(existingNode, ev, actorLive);
    return true;
  }

  const itemsHost = canUseDomNode(streamItemsHostEl) ? streamItemsHostEl : null;
  if (!itemsHost) return false;

  const firstChild = itemsHost.childNodes && itemsHost.childNodes[0];
  if (firstChild && hasClass(firstChild, 'empty-stage')) {
    itemsHost.replaceChildren();
  }

  const lastEl = lastChildElement(itemsHost);
  const actorId = actor?.id || ev.taskId || '';
  const turnKey = ev.turnId || '';
  const sameTurnBlock = lastEl
    && hasClass(lastEl, 'turn-block')
    && (lastEl.dataset?.actorId || '') === actorId
    && (lastEl.dataset?.turnId || '') === turnKey;

  if (ev.type === 'TOOL_CALL') {
    if (!sameTurnBlock) {
      itemsHost.append(buildTurnBlock({
        actorId,
        actorTitle: actorDisplayName(actorId, actor?.title),
        model: actorExecutionIdentityText(actor),
        turnId: ev.turnId || null,
        createdAt: ev.createdAt,
        isLive: actorLive,
        items: [ev],
      }));
      return true;
    }
    return false;
  }

  if (sameTurnBlock) {
    if (ev.type === 'PHASE' || ev.type === 'RETRY' || ev.type === 'WAITING' || ev.type === 'BLOCKER') {
      const sev = ev.type === 'BLOCKER' ? 'err' : (ev.type === 'RETRY' || ev.type === 'WAITING') ? 'warn' : '';
      lastEl.append(buildPhaseLine(ev.label, ev.text, ev.createdAt, sev));
    } else {
      lastEl.append(buildNarrativeParagraph(ev, actorLive));
    }
    return true;
  }

  itemsHost.append(buildTurnBlock({
    actorId,
    actorTitle: actorDisplayName(actorId, actor?.title),
    model: actorExecutionIdentityText(actor),
    turnId: ev.turnId || null,
    createdAt: ev.createdAt,
    isLive: actorLive,
    items: [ev],
  }));
  return true;
}

function tryPatchBusinessEntryInPlace(entry) {
  const biz = currentBusinessCard();
  if (!biz) return false;
  const coordId = businessDetail?.coordinator?.id || biz.owner?.taskId || null;
  if (!matchesBusinessScope(entry, coordId)) return true;

  const byId = taskMap();
  const card = byId.get(entry.actorId);
  const isLive = Boolean(card && (card.status === 'running' || card.executionStatus === 'running'));
  const existingNode = liveNarrativeNodes.get(entry.id);
  if (existingNode && canUseDomNode(existingNode) && (entry.type === 'NARRATIVE' || entry.type === 'OUTPUT')) {
    patchNarrativeNodeInPlace(existingNode, entry, isLive);
    return true;
  }

  const itemsHost = canUseDomNode(streamItemsHostEl) ? streamItemsHostEl : null;
  if (!itemsHost) return false;
  const firstChild = itemsHost.childNodes && itemsHost.childNodes[0];
  if (firstChild && hasClass(firstChild, 'empty-stage')) {
    itemsHost.replaceChildren();
  }

  const lastEl = lastChildElement(itemsHost);
  const sameTurnBlock = lastEl
    && hasClass(lastEl, 'turn-block')
    && (lastEl.dataset?.actorId || '') === (entry.actorId || '')
    && (lastEl.dataset?.turnId || '') === (entry.turnId || '');

  const workers = businessDetail?.workers || biz.workers || [];
  if (entry.type === 'TOOL_CALL') {
    if (!sameTurnBlock) {
      itemsHost.append(buildTurnBlock({
        actorId: entry.actorId,
        actorTitle: actorDisplayName(entry.actorId, entry.actorTitle, workers),
        model: actorExecutionIdentityText(card),
        turnId: entry.turnId || null,
        createdAt: entry.createdAt,
        isLive,
        items: [entry],
      }));
      return true;
    }
    return false;
  }

  if (sameTurnBlock) {
    if (entry.type === 'PHASE' || entry.type === 'RETRY' || entry.type === 'WAITING' || entry.type === 'BLOCKER') {
      const sev = entry.type === 'BLOCKER' ? 'err' : (entry.type === 'RETRY' || entry.type === 'WAITING') ? 'warn' : '';
      lastEl.append(buildPhaseLine(entry.label, entry.text, entry.createdAt, sev));
    } else {
      lastEl.append(buildNarrativeParagraph(entry, isLive));
    }
    return true;
  }

  itemsHost.append(buildTurnBlock({
    actorId: entry.actorId,
    actorTitle: actorDisplayName(entry.actorId, entry.actorTitle, workers),
    model: actorExecutionIdentityText(card),
    turnId: entry.turnId || null,
    createdAt: entry.createdAt,
    isLive,
    items: [entry],
  }));
  return true;
}

function flushLiveUpdates() {
  liveFlushRafId = 0;
  if (pendingLiveActorEvents.length > 0) {
    const batch = pendingLiveActorEvents;
    pendingLiveActorEvents = [];
    const dedup = new Map();
    for (const ev of batch) dedup.set(ev.id, ev);
    let needFullRender = false;
    for (const ev of dedup.values()) {
      if (!tryPatchActorEventInPlace(ev)) {
        needFullRender = true;
        break;
      }
    }
    if (needFullRender) {
      ++streamRevision;
      renderStream(true);
    } else {
      const countEl = $('event-count');
      if (countEl) countEl.textContent = actorEvents.length + ' 条事件';
      if (followingBottom) scrollStreamToBottom(false);
    }
    updateFollowUI();
  }
  if (pendingLiveBusinessEvents.length > 0) {
    const batch = pendingLiveBusinessEvents;
    pendingLiveBusinessEvents = [];
    const dedup = new Map();
    for (const entry of batch) dedup.set(entry.id, entry);
    let needFullRender = false;
    for (const entry of dedup.values()) {
      if (!tryPatchBusinessEntryInPlace(entry)) {
        needFullRender = true;
        break;
      }
    }
    if (needFullRender) {
      ++streamRevision;
      renderStream(true);
    } else {
      const countEl = $('event-count');
      if (countEl) countEl.textContent = filteredBusinessEntries().length + ' 条事件';
      if (followingBottom) scrollStreamToBottom(false);
    }
    updateFollowUI();
  }
}

function scheduleLiveFlush() {
  if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
    if (!liveFlushRafId) {
      liveFlushRafId = window.requestAnimationFrame(flushLiveUpdates);
    }
    return;
  }
  flushLiveUpdates();
}

function mergeActorLiveEvent(rawEvent) {
  if (!rawEvent || rawEvent.kind === 'tool_output') return;
  const expectedTaskId = activeActorId();
  if (!expectedTaskId || rawEvent.taskId !== expectedTaskId) return;
  const expectedThreadId = actorDetail?.threadId ?? currentActorCard()?.threadId ?? null;
  if ((rawEvent.threadId || null) !== expectedThreadId) return;
  if (rawEvent.kind === 'plan_update') {
    const parsed = parseLivePlanEvent(rawEvent);
    if (parsed) {
      livePlans.set(rawEvent.taskId, parsed);
      renderTodoDock(false);
      renderSidebar(false);
      if (inspectorOpen) renderInspector();
    }
    return;
  }

  const next = normalizeActorEvent({ ...rawEvent, id: 'event:' + rawEvent.key });
  const existingIdx = actorEventIndexById.get(next.id);
  if (existingIdx === undefined) {
    actorEventIndexById.set(next.id, actorEvents.length);
    actorEvents.push(next);
    if (!followingBottom) unreadCount++;
  } else {
    actorEvents[existingIdx] = next;
  }
  const maxEvents = loadedHistoryPages > 0 ? MAX_HISTORY_EVENTS : MAX_STREAM_EVENTS;
  if (actorEvents.length > maxEvents) {
    actorEvents = actorEvents.slice(-maxEvents);
    rebuildActorEventIndex();
  }
  pendingLiveActorEvents.push(next);
  scheduleLiveFlush();
}

function mergeBusinessLiveEvent(rawEvent) {
  if (!rawEvent || !rawEvent.taskId || rawEvent.kind === 'tool_output') return;
  if (!activeView || activeView.kind !== 'business') return;
  const biz = currentBusinessCard();
  if (!biz) return;
  const byId = taskMap();
  const coordId = businessDetail?.coordinator?.id || biz.owner?.taskId || null;
  if (isCoordinatorActorId(rawEvent.taskId, coordId)) return;
  const detailWorkers = businessDetail?.businessTask?.id === biz.id ? (businessDetail.workers || []) : [];
  const knownBizWorkerIds = new Set([
    ...detailWorkers.map(w => w.id),
    ...(biz.workers || []).map(w => w.id),
  ]);
  const snapshotCard = byId.get(rawEvent.taskId);
  if (!knownBizWorkerIds.has(rawEvent.taskId)) {
    const belongsToOtherBiz = (snapshotCard?.businessTaskId && snapshotCard.businessTaskId !== biz.id)
      || businessTasksList().some(other => other.id !== biz.id && (other.workers || []).some(w => w.id === rawEvent.taskId));
    if (belongsToOtherBiz) return;
  }
  const workerCard = detailWorkers.find(w => w.id === rawEvent.taskId) || snapshotCard;
  if (rawEvent.kind === 'plan_update') {
    const expectedWorkerThread = workerCard?.threadId || null;
    if (expectedWorkerThread && rawEvent.threadId && rawEvent.threadId !== expectedWorkerThread) return;
    const parsed = parseLivePlanEvent(rawEvent);
    if (parsed) {
      livePlans.set(rawEvent.taskId, parsed);
      renderTodoDock(false);
      renderSidebar(false);
      if (inspectorOpen) renderInspector();
    }
    return;
  }
  const actorTitle = workerCard?.title || rawEvent.taskId;
  const entryId = 'exec:' + rawEvent.taskId + ':' + rawEvent.threadId + ':' + rawEvent.key;
  const nextEntry = {
    id: entryId,
    kind: 'execution',
    actorId: rawEvent.taskId,
    actorTitle,
    actorRole: 'worker',
    type: inferEventType(rawEvent),
    eventKind: rawEvent.kind || 'agent_message',
    label: rawEvent.label || 'Agent',
    text: String(rawEvent.text ?? ''),
    turnId: rawEvent.turnId ?? null,
    createdAt: rawEvent.createdAt ?? null,
    seq: typeof rawEvent.seq === 'number' ? rawEvent.seq : 0,
    meta: { threadId: rawEvent.threadId ?? null },
  };

  const existingIdx = businessTimelineIndexById.get(entryId);
  if (existingIdx === undefined) {
    businessTimelineIndexById.set(entryId, businessTimeline.length);
    businessTimeline.push(nextEntry);
    if (!followingBottom && matchesBusinessScope(nextEntry, coordId)) unreadCount++;
  } else {
    businessTimeline[existingIdx] = nextEntry;
  }
  const maxEvents = loadedHistoryPages > 0 ? MAX_HISTORY_EVENTS : MAX_STREAM_EVENTS;
  if (businessTimeline.length > maxEvents) {
    businessTimeline = businessTimeline.slice(-maxEvents);
    rebuildBusinessTimelineIndex();
  }
  pendingLiveBusinessEvents.push(nextEntry);
  scheduleLiveFlush();
}

async function loadOlderHistory() {
  if (!activeView || historyLoading || !historyHasMore || !historyNextCursor) return;
  const token = activeRequestToken;
  const viewSnap = { ...activeView };
  const cursorToLoad = historyNextCursor;
  historyLoading = true;
  historyError = '';
  refreshHistoryBanner();

  const signal = createAbortSignal('history');
  try {
    if (viewSnap.kind === 'business') {
      const url = '/api/business-tasks/' + encodeURIComponent(viewSnap.businessTaskId)
        + '/history?before=' + encodeURIComponent(cursorToLoad)
        + '&limit=' + BUSINESS_PAGE_LIMIT;
      const response = await fetch(url, signal ? { signal } : undefined);
      if (token !== activeRequestToken || activeView?.kind !== 'business' || activeView.businessTaskId !== viewSnap.businessTaskId) return;
      if (!response.ok) throw new Error('HTTP ' + response.status);
      const page = await response.json();
      if (token !== activeRequestToken || activeView?.kind !== 'business' || activeView.businessTaskId !== viewSnap.businessTaskId) return;

      const biz = currentBusinessCard();
      const coord = businessDetail?.coordinator || (biz?.owner?.taskId ? taskMap().get(biz.owner.taskId) : null);
      const coordId = coord?.id || biz?.owner?.taskId || null;
      const existingIds = new Set(businessTimeline.map(item => item.id));
      const olderEntries = (Array.isArray(page.timeline) ? page.timeline : [])
        .filter(item => item && !existingIds.has(item.id) && !isCoordinatorExecutionEntry(item, coordId));
      historyHasMore = Boolean(page.pageInfo?.hasMore);
      historyNextCursor = page.pageInfo?.nextCursor || null;
      loadedHistoryPages++;

      if (olderEntries.length > 0) {
        businessTimeline = [...olderEntries, ...businessTimeline];
        rebuildBusinessTimelineIndex();
        const scroller = $('stream-scroll');
        const itemsHost = canUseDomNode(streamItemsHostEl) ? streamItemsHostEl : null;
        if (itemsHost && typeof itemsHost.prepend === 'function') {
          const prevH = scroller ? (scroller.scrollHeight || 0) : 0;
          const prevTop = scroller ? (scroller.scrollTop || 0) : 0;
          const anchorEl = itemsHost.firstElementChild || null;
          const anchorTopBefore = anchorEl && typeof anchorEl.getBoundingClientRect === 'function'
            ? anchorEl.getBoundingClientRect().top
            : null;
          const byId = taskMap();
          const workers = businessDetail?.workers || (biz?.workers || []).map(w => byId.get(w.id) || w);
          const filteredOlder = olderEntries.filter(entry => matchesBusinessScope(entry, coordId));
          if (filteredOlder.length > 0) {
            itemsHost.prepend(buildBusinessEntriesFragment(filteredOlder, workers, coord, byId));
            if (scroller) {
              programmaticScroll = true;
              const delta = anchorEl && anchorTopBefore !== null
                ? (anchorEl.getBoundingClientRect().top - anchorTopBefore)
                : ((scroller.scrollHeight || 0) - prevH);
              if (delta > 0) scroller.scrollTop = prevTop + delta;
              programmaticScroll = false;
            }
          }
          const countEl = $('event-count');
          if (countEl) countEl.textContent = filteredBusinessEntries().length + ' 条事件';
        } else {
          ++streamRevision;
          renderStream(true);
        }
      }
      saveCurrentViewToCache();
      return;
    }

    const taskId = viewSnap.taskId;
    const url = '/api/tasks/' + encodeURIComponent(taskId)
      + '/history?before=' + encodeURIComponent(cursorToLoad)
      + '&limit=' + ACTOR_PAGE_LIMIT;
    const response = await fetch(url, signal ? { signal } : undefined);
    if (token !== activeRequestToken || activeActorId() !== taskId) return;
    if (!response.ok) throw new Error('HTTP ' + response.status);
    const page = await response.json();
    if (token !== activeRequestToken || activeActorId() !== taskId) return;

    const existingMsgIds = new Set((actorDetail?.messages || []).map(m => m.id));
    const olderMsgs = (Array.isArray(page.messages) ? page.messages : []).filter(m => m && !existingMsgIds.has(m.id));
    const olderEvs = (Array.isArray(page.timeline) ? page.timeline : [])
      .map(normalizeActorEvent)
      .filter(ev => !actorEventIndexById.has(ev.id));

    historyHasMore = Boolean(page.pageInfo?.hasMore);
    historyNextCursor = page.pageInfo?.nextCursor || null;
    loadedHistoryPages++;

    if (olderMsgs.length > 0 || olderEvs.length > 0) {
      if (actorDetail) {
        actorDetail = {
          ...actorDetail,
          messages: mergeMessagesById(olderMsgs, actorDetail.messages || []),
        };
      }
      if (olderEvs.length > 0) {
        actorEvents = mergeNormalizedEventsById(olderEvs, actorEvents, MAX_HISTORY_EVENTS);
        rebuildActorEventIndex();
      }

      const scroller = $('stream-scroll');
      const itemsHost = canUseDomNode(streamItemsHostEl) ? streamItemsHostEl : null;
      if (itemsHost && typeof itemsHost.prepend === 'function') {
        const prevH = scroller ? (scroller.scrollHeight || 0) : 0;
        const prevTop = scroller ? (scroller.scrollTop || 0) : 0;
        const anchorEl = itemsHost.firstElementChild || null;
        const anchorTopBefore = anchorEl && typeof anchorEl.getBoundingClientRect === 'function'
          ? anchorEl.getBoundingClientRect().top
          : null;
        const actor = currentActorCard();
        const olderStreamItems = buildActorStreamItemsFrom(actor, olderMsgs, olderEvs, null);
        if (olderStreamItems.length > 0) {
          itemsHost.prepend(buildActorItemsFragment(olderStreamItems, actor));
          if (scroller) {
            programmaticScroll = true;
            const delta = anchorEl && anchorTopBefore !== null
              ? (anchorEl.getBoundingClientRect().top - anchorTopBefore)
              : ((scroller.scrollHeight || 0) - prevH);
            if (delta > 0) scroller.scrollTop = prevTop + delta;
            programmaticScroll = false;
          }
        }
        const countEl = $('event-count');
        if (countEl) countEl.textContent = actorEvents.length + ' 条事件';
      } else {
        ++streamRevision;
        renderStream(true);
      }
    }
    saveCurrentViewToCache();
  } catch (error) {
    if (isAbortError(error)) return;
    if (token === activeRequestToken) {
      historyError = error?.message || '加载失败';
    }
  } finally {
    if (token === activeRequestToken) {
      historyLoading = false;
      refreshHistoryBanner();
    }
  }
}

async function fetchActorDetail(taskId, token, backgroundOnly, preserveLoadedHistory) {
  const signal = backgroundOnly ? undefined : createAbortSignal('detail');
  const fetchInit = {
    headers: {
      'X-Dashboard-Limit': String(ACTOR_PAGE_LIMIT),
      'X-Dashboard-Compact': '1',
    },
    ...(signal ? { signal } : {}),
  };
  const response = await fetch('/api/tasks/' + encodeURIComponent(taskId), fetchInit);
  if (token !== activeRequestToken || activeActorId() !== taskId) return false;
  if (response.status === 404) {
    invalidateViewCache('actor:' + taskId);
    activeView = null;
    resetViewStateForSwitch();
    renderAll(true);
    return false;
  }
  if (!response.ok) throw new Error('读取执行详情失败 · HTTP ' + response.status);
  const nextDetail = await response.json();
  if (token !== activeRequestToken || activeActorId() !== taskId) return false;

  const prevDetail = actorDetail;
  const prevThreadId = prevDetail ? prevDetail.threadId : undefined;
  const threadChanged = prevThreadId !== undefined && prevThreadId !== nextDetail.threadId;
  if (threadChanged) {
    actorEvents = [];
    actorEventIndexById = new Map();
    openToolKeys.clear();
    closedToolKeys.clear();
    historyHasMore = false;
    historyNextCursor = null;
    loadedHistoryPages = 0;
  }

  const keepHistory = Boolean(preserveLoadedHistory && !threadChanged && prevDetail && loadedHistoryPages > 0);
  const mergedMessages = keepHistory
    ? mergeMessagesById(prevDetail.messages || [], nextDetail.messages || [])
    : (nextDetail.messages || []);

  const prevMsgCount = prevDetail?.messages?.length ?? -1;
  const prevLastMsgId = prevDetail?.messages?.at?.(-1)?.id ?? '';
  const prevLastMsgStatus = prevDetail?.messages?.at?.(-1)?.status ?? '';
  const prevEventCount = actorEvents.length;
  const prevLastEv = actorEvents.at(-1);
  const prevLastEvSig = prevLastEv ? (prevLastEv.id + ':' + (prevLastEv.text || '').length + ':' + prevLastEv.kind) : '';

  actorDetail = { ...nextDetail, messages: mergedMessages };
  pruneClosedDecisionDrafts(nextDetail.decisions);
  const incoming = (nextDetail.timeline || nextDetail.events || []).map(normalizeActorEvent);
  if (nextDetail.history?.kind === 'unavailable') {
    if (threadChanged) {
      actorEvents = incoming.slice(-MAX_STREAM_EVENTS);
    } else {
      actorEvents = mergeNormalizedEventsById(actorEvents, incoming, keepHistory ? MAX_HISTORY_EVENTS : MAX_STREAM_EVENTS);
    }
    if (!backgroundOnly) scheduleDetailRetry();
    noticeMessage = (nextDetail.history.reason || '执行历史暂不可用') + ' · 保留可见记录并自动重试';
    noticeRight = nextDetail.cursor ? '游标 ' + nextDetail.cursor : '';
  } else {
    if (keepHistory) {
      actorEvents = mergeNormalizedEventsById(actorEvents, incoming, MAX_HISTORY_EVENTS);
    } else {
      actorEvents = incoming.slice(-MAX_STREAM_EVENTS);
      if (nextDetail.pageInfo) {
        historyHasMore = Boolean(nextDetail.pageInfo.hasMore);
        historyNextCursor = nextDetail.pageInfo.nextCursor || null;
      } else {
        historyHasMore = false;
        historyNextCursor = null;
      }
    }
    if (!backgroundOnly) {
      needsDetail = false;
      detailRetryDelay = RETRY_BASE_MS;
    }
    if (streamState !== 'reconnecting') {
      noticeMessage = '';
      noticeRight = '';
    }
  }
  rebuildActorEventIndex();
  activeCursor = nextDetail.cursor || activeCursor;
  activeSnapshotSig = computeSnapshotTargetSignature();

  const nextLastMsg = mergedMessages.at(-1);
  const nextLastEv = actorEvents.at(-1);
  const nextLastEvSig = nextLastEv ? (nextLastEv.id + ':' + (nextLastEv.text || '').length + ':' + nextLastEv.kind) : '';
  const dataChanged = !backgroundOnly
    || threadChanged
    || prevMsgCount !== mergedMessages.length
    || prevLastMsgId !== (nextLastMsg?.id ?? '')
    || prevLastMsgStatus !== (nextLastMsg?.status ?? '')
    || prevEventCount !== actorEvents.length
    || prevLastEvSig !== nextLastEvSig
    || (prevDetail?.decisions?.length ?? -1) !== (nextDetail.decisions?.length ?? 0);

  if (dataChanged) {
    ++streamRevision;
  }
  renderNotice();
  renderTopbar(false);
  renderScopeBar(false);
  renderTodoDock(false);
  renderStream(dataChanged && !backgroundOnly);
  if (backgroundOnly && dataChanged) renderStream(false);
  renderComposer();
  if (inspectorOpen) renderInspector();
  saveCurrentViewToCache();
  return true;
}

async function refreshActorDetailInBackground(taskId, token) {
  if (detailLoading || activeActorId() !== taskId) return;
  try {
    await fetchActorDetail(taskId, token, true, true);
  } catch {}
}

function openActorEventStream(taskId, token) {
  if (token !== activeRequestToken || activeActorId() !== taskId) return;
  closeActiveStream();
  const nextStream = new EventSource(
    '/api/events?taskId=' + encodeURIComponent(taskId)
    + '&after=' + encodeURIComponent(activeCursor)
    + '&threadId=' + encodeURIComponent(actorDetail?.threadId || ''),
  );
  stream = nextStream;
  streamState = 'connecting';
  renderConnection();

  nextStream.onopen = () => {
    if (token !== activeRequestToken || stream !== nextStream) return;
    streamState = 'live';
    if (actorDetail?.history?.kind !== 'unavailable') {
      noticeMessage = '';
      noticeRight = '';
    }
    renderNotice();
    renderConnection();
  };
  nextStream.onerror = () => {
    if (token !== activeRequestToken || stream !== nextStream) return;
    streamState = 'reconnecting';
    noticeMessage = '实时流连接中断，正在静默重连…';
    noticeRight = activeCursor ? 'Last-Event-ID: ' + activeCursor : '';
    renderNotice();
    renderConnection();
  };
  nextStream.addEventListener('reset', () => {
    if (token !== activeRequestToken || stream !== nextStream) return;
    invalidateViewCache('actor:' + taskId);
    ++activeRequestToken;
    nextStream.close();
    stream = null;
    streamState = 'reconnecting';
    noticeMessage = '正在重新同步执行流…（已保留当前可见内容）';
    noticeRight = activeCursor ? 'Last-Event-ID: ' + activeCursor : '';
    if (!needsDetail) scheduleDetailRetry();
    renderNotice();
    renderConnection();
  });
  nextStream.addEventListener('execution', message => {
    if (token !== activeRequestToken || stream !== nextStream) return;
    if (message && message.lastEventId) activeCursor = String(message.lastEventId);
    try {
      mergeActorLiveEvent(JSON.parse(message.data));
    } catch {}
  });
}

async function connectActor(taskId, recovering) {
  const token = ++activeRequestToken;
  closeActiveStream();
  abortDetailRequests();
  cancelPendingLiveFlush();

  const cached = !recovering ? viewDetailCache.get('actor:' + taskId) : null;
  const expectedThread = currentActorCard()?.threadId ?? null;
  const canUseCache = Boolean(
    cached
    && cached.kind === 'actor'
    && cached.detail
    && (cached.threadId ?? null) === expectedThread
    && cached.detail.history?.kind !== 'unavailable',
  );

  if (canUseCache) {
    actorDetail = cached.detail;
    actorEvents = cached.events.slice();
    rebuildActorEventIndex();
    businessDetail = null;
    businessTimeline = [];
    businessTimelineIndexById = new Map();
    activeCursor = cached.cursor || '';
    historyHasMore = cached.historyHasMore;
    historyNextCursor = cached.historyNextCursor;
    loadedHistoryPages = cached.loadedHistoryPages;
    historyLoading = false;
    historyError = '';
    followingBottom = cached.followingBottom;
    unreadCount = 0;
    openToolKeys.clear();
    for (const k of cached.openToolKeys) openToolKeys.add(k);
    closedToolKeys.clear();
    for (const k of cached.closedToolKeys) closedToolKeys.add(k);
    localResolvedGates.clear();
    detailLoading = false;
    needsDetail = false;
    noticeMessage = '';
    noticeRight = '';
    ++streamRevision;
    streamRenderKey = null;
    scopeRenderKey = null;
    todoDockRenderKey = null;
    topbarRenderKey = null;

    renderSidebar(false);
    renderTopbar(true);
    renderScopeBar(true);
    renderNotice();
    renderTodoDock(true);
    renderStream(true);
    if (!followingBottom) {
      const scroller = $('stream-scroll');
      if (scroller) {
        programmaticScroll = true;
        scroller.scrollTop = cached.scrollTop || 0;
        programmaticScroll = false;
      }
    }
    renderComposer();
    renderConnection();
    if (inspectorOpen) renderInspector();

    openActorEventStream(taskId, token);
    void refreshActorDetailInBackground(taskId, token);
    return;
  }

  detailLoading = true;
  if (!recovering) {
    resetViewStateForSwitch();
    detailLoading = true;
  } else if (actorDetail && (currentActorCard()?.threadId ?? null) !== actorDetail.threadId) {
    actorDetail = {
      ...actorDetail,
      threadId: currentActorCard()?.threadId ?? null,
      history: { kind: 'unavailable', reason: 'Thread 已切换，正在重新读取执行历史' },
      timeline: [],
      events: [],
    };
    actorEvents = [];
    actorEventIndexById = new Map();
    activeCursor = '';
    openToolKeys.clear();
    closedToolKeys.clear();
    ++streamRevision;
    noticeMessage = 'Thread 已切换，正在重新读取执行历史';
    noticeRight = '';
  }

  renderSidebar(false);
  renderTopbar(true);
  renderScopeBar(true);
  renderNotice();
  renderTodoDock(true);
  renderStream(true);
  renderComposer();
  renderConnection();

  try {
    const ok = await fetchActorDetail(taskId, token, false, false);
    if (!ok || token !== activeRequestToken || activeActorId() !== taskId) return;
  } catch (error) {
    if (isAbortError(error) || token !== activeRequestToken || activeActorId() !== taskId) return;
    noticeMessage = (error?.message || '读取执行详情失败') + ' · 自动重试中';
    scheduleDetailRetry();
    renderNotice();
    renderConnection();
    return;
  } finally {
    if (token === activeRequestToken) detailLoading = false;
  }

  openActorEventStream(taskId, token);
}

async function fetchBusinessDetail(businessTaskId, token, backgroundOnly, preserveLoadedHistory) {
  const signal = backgroundOnly ? undefined : createAbortSignal('detail');
  const fetchInit = {
    headers: {
      'X-Dashboard-Limit': String(BUSINESS_PAGE_LIMIT),
    },
    ...(signal ? { signal } : {}),
  };
  const response = await fetch('/api/business-tasks/' + encodeURIComponent(businessTaskId), fetchInit);
  if (token !== activeRequestToken || activeView?.kind !== 'business' || activeView.businessTaskId !== businessTaskId) return false;
  if (response.status === 404) {
    invalidateViewCache('biz:' + businessTaskId);
    activeView = null;
    resetViewStateForSwitch();
    renderAll(true);
    return false;
  }
  if (!response.ok) throw new Error('读取业务任务详情失败 · HTTP ' + response.status);
  const nextDetail = await response.json();
  if (token !== activeRequestToken || activeView?.kind !== 'business' || activeView.businessTaskId !== businessTaskId) return false;

  const prevCount = businessTimeline.length;
  const prevLast = businessTimeline.at(-1);
  const prevLastSig = prevLast ? (prevLast.id + ':' + (prevLast.text || '').length) : '';
  const prevDecCount = businessDetail?.decisions?.length ?? -1;

  businessDetail = nextDetail;
  pruneClosedDecisionDrafts(nextDetail.decisions);
  const coordId = nextDetail.coordinator?.id || nextDetail.businessTask?.owner?.taskId || null;
  const incoming = (Array.isArray(nextDetail.timeline) ? nextDetail.timeline : [])
    .filter(entry => !isCoordinatorExecutionEntry(entry, coordId));
  const keepHistory = Boolean((backgroundOnly || preserveLoadedHistory) && businessTimeline.length > 0);
  if (keepHistory) {
    const sanitizedExisting = businessTimeline.filter(entry => !isCoordinatorExecutionEntry(entry, coordId));
    businessTimeline = mergeNormalizedEventsById(sanitizedExisting, incoming, loadedHistoryPages > 0 ? MAX_HISTORY_EVENTS : MAX_STREAM_EVENTS);
  } else {
    businessTimeline = incoming.slice(-MAX_STREAM_EVENTS);
    if (nextDetail.pageInfo) {
      historyHasMore = Boolean(nextDetail.pageInfo.hasMore);
      historyNextCursor = nextDetail.pageInfo.nextCursor || null;
    } else {
      historyHasMore = false;
      historyNextCursor = null;
    }
  }
  rebuildBusinessTimelineIndex();
  activeCursor = nextDetail.cursor || activeCursor;
  if (!backgroundOnly) {
    needsDetail = false;
    detailRetryDelay = RETRY_BASE_MS;
    if (streamState !== 'reconnecting') {
      noticeMessage = '';
      noticeRight = '';
    }
  }
  activeSnapshotSig = computeSnapshotTargetSignature();

  const nextLast = businessTimeline.at(-1);
  const nextLastSig = nextLast ? (nextLast.id + ':' + (nextLast.text || '').length) : '';
  const dataChanged = !backgroundOnly
    || prevCount !== businessTimeline.length
    || prevLastSig !== nextLastSig
    || prevDecCount !== (nextDetail.decisions?.length ?? 0);

  if (dataChanged) {
    ++streamRevision;
  }
  renderNotice();
  renderTopbar(false);
  renderScopeBar(false);
  renderTodoDock(false);
  renderStream(dataChanged && !backgroundOnly);
  if (backgroundOnly && dataChanged) renderStream(false);
  renderComposer();
  if (inspectorOpen) renderInspector();
  saveCurrentViewToCache();
  return true;
}

async function refreshBusinessDetailInBackground(businessTaskId, token) {
  if (detailLoading || activeView?.kind !== 'business' || activeView.businessTaskId !== businessTaskId) return;
  try {
    await fetchBusinessDetail(businessTaskId, token, true, true);
  } catch {}
}

function openBusinessEventStream(businessTaskId, token) {
  if (token !== activeRequestToken || activeView?.kind !== 'business' || activeView.businessTaskId !== businessTaskId) return;
  closeActiveStream();
  const nextStream = new EventSource(
    '/api/events?businessTaskId=' + encodeURIComponent(businessTaskId)
    + '&after=' + encodeURIComponent(activeCursor),
  );
  stream = nextStream;
  streamState = 'connecting';
  renderConnection();

  nextStream.onopen = () => {
    if (token !== activeRequestToken || stream !== nextStream) return;
    streamState = 'live';
    noticeMessage = '';
    noticeRight = '';
    renderNotice();
    renderConnection();
  };
  nextStream.onerror = () => {
    if (token !== activeRequestToken || stream !== nextStream) return;
    streamState = 'reconnecting';
    noticeMessage = '实时流连接中断，正在静默重连…';
    noticeRight = activeCursor ? 'Last-Event-ID: ' + activeCursor : '';
    renderNotice();
    renderConnection();
  };
  nextStream.addEventListener('reset', () => {
    if (token !== activeRequestToken || stream !== nextStream) return;
    invalidateViewCache('biz:' + businessTaskId);
    ++activeRequestToken;
    nextStream.close();
    stream = null;
    streamState = 'reconnecting';
    noticeMessage = '正在重新同步执行流…（已保留当前可见内容）';
    noticeRight = activeCursor ? 'Last-Event-ID: ' + activeCursor : '';
    if (!needsDetail) scheduleDetailRetry();
    renderNotice();
    renderConnection();
  });
  nextStream.addEventListener('execution', message => {
    if (token !== activeRequestToken || stream !== nextStream) return;
    if (message && message.lastEventId) activeCursor = String(message.lastEventId);
    try {
      mergeBusinessLiveEvent(JSON.parse(message.data));
    } catch {}
  });
}

async function connectBusiness(businessTaskId, recovering, initialScope) {
  const token = ++activeRequestToken;
  closeActiveStream();
  abortDetailRequests();
  cancelPendingLiveFlush();

  const cached = !recovering ? viewDetailCache.get('biz:' + businessTaskId) : null;
  if (cached && cached.kind === 'business' && cached.detail) {
    businessDetail = cached.detail;
    businessTimeline = cached.timeline.slice();
    rebuildBusinessTimelineIndex();
    actorDetail = null;
    actorEvents = [];
    actorEventIndexById = new Map();
    activeCursor = cached.cursor || '';
    historyHasMore = cached.historyHasMore;
    historyNextCursor = cached.historyNextCursor;
    loadedHistoryPages = cached.loadedHistoryPages;
    historyLoading = false;
    historyError = '';
    followingBottom = cached.followingBottom;
    unreadCount = 0;
    selectedScope = initialScope || 'all';
    openToolKeys.clear();
    for (const k of cached.openToolKeys) openToolKeys.add(k);
    closedToolKeys.clear();
    for (const k of cached.closedToolKeys) closedToolKeys.add(k);
    localResolvedGates.clear();
    detailLoading = false;
    needsDetail = false;
    noticeMessage = '';
    noticeRight = '';
    ++streamRevision;
    streamRenderKey = null;
    scopeRenderKey = null;
    todoDockRenderKey = null;
    topbarRenderKey = null;

    renderSidebar(false);
    renderTopbar(true);
    renderScopeBar(true);
    renderNotice();
    renderTodoDock(true);
    renderStream(true);
    if (!followingBottom) {
      const scroller = $('stream-scroll');
      if (scroller) {
        programmaticScroll = true;
        scroller.scrollTop = cached.scrollTop || 0;
        programmaticScroll = false;
      }
    }
    renderComposer();
    renderConnection();
    if (inspectorOpen) renderInspector();

    openBusinessEventStream(businessTaskId, token);
    void refreshBusinessDetailInBackground(businessTaskId, token);
    return;
  }

  detailLoading = true;
  if (!recovering) {
    resetViewStateForSwitch();
    detailLoading = true;
    selectedScope = initialScope || 'all';
  }

  renderSidebar(false);
  renderTopbar(true);
  renderScopeBar(true);
  renderNotice();
  renderTodoDock(true);
  renderStream(true);
  renderComposer();
  renderConnection();

  try {
    const ok = await fetchBusinessDetail(businessTaskId, token, false, false);
    if (!ok || token !== activeRequestToken || activeView?.kind !== 'business' || activeView.businessTaskId !== businessTaskId) return;
  } catch (error) {
    if (isAbortError(error) || token !== activeRequestToken) return;
    noticeMessage = (error?.message || '读取业务任务详情失败') + ' · 自动重试中';
    scheduleDetailRetry();
    renderNotice();
    renderConnection();
    return;
  } finally {
    if (token === activeRequestToken) detailLoading = false;
  }

  openBusinessEventStream(businessTaskId, token);
}

async function selectCoordinator(projectId) {
  const project = projectById(projectId) || projectsList()[0];
  if (!project) return;
  if (activeView?.kind === 'coordinator' && activeView.projectId === project.id) return;
  saveCurrentViewToCache();
  hasInitializedView = true;
  activeView = { kind: 'coordinator', projectId: project.id, taskId: project.coordinatorTaskId };
  await connectActor(project.coordinatorTaskId, false);
}

async function selectBusinessTask(businessTaskId, initialScope = 'all') {
  const nextScope = initialScope || 'all';
  if (activeView?.kind === 'business' && activeView.businessTaskId === businessTaskId) {
    setBusinessScope(nextScope);
    return;
  }
  saveCurrentViewToCache();
  hasInitializedView = true;
  activeView = { kind: 'business', businessTaskId };
  selectedScope = nextScope;
  await connectBusiness(businessTaskId, false, nextScope);
}

async function selectTask(taskId, recovering = false) {
  if (!recovering) saveCurrentViewToCache();
  hasInitializedView = true;
  const project = projectsList().find(p => p.coordinatorTaskId === taskId);
  if (project) {
    activeView = { kind: 'coordinator', projectId: project.id, taskId };
  } else {
    activeView = { kind: 'task', taskId };
  }
  await connectActor(taskId, Boolean(recovering));
}

function renderAll(force) {
  renderRuntime();
  renderSidebar(force);
  renderTopbar(force);
  renderScopeBar(force);
  renderNotice();
  renderTodoDock(force);
  renderStream(force);
  renderComposer();
  renderConnection();
  if (inspectorOpen) renderInspector();
  if (cmdkOpen) renderCmdk();
}

async function refresh() {
  if (polling) return;
  polling = true;
  try {
    const reqHeaders = { 'X-Dashboard-View': 'workbench' };
    if (snapshotEtag && snapshot) reqHeaders['If-None-Match'] = snapshotEtag;
    const response = await fetch('/api/snapshot', { headers: reqHeaders });
    if (response.status === 304 && snapshot) {
      snapshotStale = false;
      const serverNowRaw = response.headers && typeof response.headers.get === 'function' ? response.headers.get('x-dashboard-now') : null;
      if (serverNowRaw && Number.isFinite(Number(serverNowRaw))) {
        snapshot.now = Number(serverNowRaw);
      }
      snapshotReceivedAt = Date.now();
      renderRuntime();
      renderTodoDock(false);
      if (activeView && !detailLoading && needsDetail && Date.now() >= detailRetryAt) {
        if (activeView.kind === 'business') await connectBusiness(activeView.businessTaskId, true);
        else await connectActor(activeView.taskId, true);
      }
      return;
    }
    if (!response.ok) throw new Error('读取工作台失败 · HTTP ' + response.status);
    const nextEtag = response.headers && typeof response.headers.get === 'function' ? response.headers.get('etag') : null;
    if (nextEtag) snapshotEtag = nextEtag;
    snapshot = await response.json();
    rebuildSnapshotIndex();
    pruneClosedDecisionDrafts(snapshot?.decisions);
    snapshotStale = false;
    snapshotReceivedAt = Date.now();
    if (noticeMessage.includes('最后已知状态') || noticeMessage.includes('读取工作台失败')) {
      noticeMessage = '';
      noticeRight = '';
    }

    if (!hasInitializedView && !activeView && projectsList().length > 0) {
      hasInitializedView = true;
      const initialProject = (projectFilter ? projectById(projectFilter) : null) || projectsList()[0];
      if (initialProject) {
        activeView = { kind: 'coordinator', projectId: initialProject.id, taskId: initialProject.coordinatorTaskId };
        renderAll(true);
        await connectActor(initialProject.coordinatorTaskId, false);
        return;
      }
    }

    renderRuntime();
    renderSidebar(false);
    renderTopbar(false);
    renderTodoDock(false);
    renderComposer();

    if (activeView?.kind === 'business') {
      if (!businessById(activeView.businessTaskId)) {
        invalidateViewCache('biz:' + activeView.businessTaskId);
        activeView = null;
        resetViewStateForSwitch();
        renderAll(true);
      } else if (!detailLoading && needsDetail && Date.now() >= detailRetryAt) {
        await connectBusiness(activeView.businessTaskId, true);
      } else {
        const nextSig = computeSnapshotTargetSignature();
        if (nextSig && nextSig !== activeSnapshotSig) {
          activeSnapshotSig = nextSig;
          void refreshBusinessDetailInBackground(activeView.businessTaskId, activeRequestToken);
        } else {
          renderStream(false);
        }
      }
    } else if (activeView) {
      const taskId = activeView.taskId;
      const latestTask = taskMap().get(taskId);
      if (!latestTask) {
        invalidateViewCache('actor:' + taskId);
        activeView = null;
        resetViewStateForSwitch();
        renderAll(true);
      } else if (actorDetail && (latestTask.threadId ?? null) !== (actorDetail.threadId ?? null)) {
        invalidateViewCache('actor:' + taskId);
        await connectActor(taskId, true);
      } else if (!detailLoading && needsDetail && Date.now() >= detailRetryAt) {
        await connectActor(taskId, true);
      } else {
        const nextSig = computeSnapshotTargetSignature();
        if (nextSig && nextSig !== activeSnapshotSig) {
          activeSnapshotSig = nextSig;
          void refreshActorDetailInBackground(taskId, activeRequestToken);
        } else {
          renderStream(false);
        }
      }
    } else {
      renderStream(false);
    }

    renderNotice();
    renderConnection();
    if (inspectorOpen) renderInspector();
  } catch (error) {
    snapshotStale = true;
    noticeMessage = (error?.message || '快照不可用') + (snapshot ? ' · 以下显示最后已知状态' : ' · 尚无可用记录');
    renderRuntime();
    renderSidebar(false);
    renderTopbar(true);
    renderNotice();
    renderConnection();
  } finally {
    polling = false;
  }
}

function bindEvents() {
  const themeBtn = $('theme-btn');
  if (themeBtn) themeBtn.addEventListener('click', toggleTheme);

  const openCmdkBtn = $('open-cmdk-btn');
  if (openCmdkBtn) openCmdkBtn.addEventListener('click', openCmdk);

  const tbCmdkBtn = $('tb-cmdk-btn');
  if (tbCmdkBtn) tbCmdkBtn.addEventListener('click', openCmdk);

  const toggleSbBtn = $('toggle-sb-btn');
  if (toggleSbBtn) toggleSbBtn.addEventListener('click', toggleSidebar);

  const sbResizer = $('sb-resizer');
  if (sbResizer) {
    let draggingSidebar = false;
    sbResizer.addEventListener('mousedown', event => {
      if (event && typeof event.button === 'number' && event.button !== 0) return;
      if (event && typeof event.preventDefault === 'function') event.preventDefault();
      draggingSidebar = true;
      setClass(sbResizer, 'dragging', true);
      setClass($('shell'), 'resizing', true);
    });
    sbResizer.addEventListener('dblclick', () => {
      applySidebarWidth(SIDEBAR_DEFAULT_WIDTH, true);
      showToast('左侧栏宽度已重置');
    });
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('mousemove', event => {
        if (!draggingSidebar) return;
        const x = event && typeof event.clientX === 'number' ? event.clientX : sidebarWidth;
        applySidebarWidth(x, false);
      });
      window.addEventListener('mouseup', () => {
        if (!draggingSidebar) return;
        draggingSidebar = false;
        setClass(sbResizer, 'dragging', false);
        setClass($('shell'), 'resizing', false);
        applySidebarWidth(sidebarWidth, true);
      });
    }
  }

  const urgentBtn = $('tb-urgent-btn');
  if (urgentBtn) urgentBtn.addEventListener('click', jumpNextUrgentGate);

  const toolsBtn = $('tb-tools-btn');
  if (toolsBtn) toolsBtn.addEventListener('click', toggleExpandAllTools);

  const inspectBtn = $('tb-inspect-btn');
  if (inspectBtn) inspectBtn.addEventListener('click', openInspector);

  const insClose = $('ins-close');
  if (insClose) insClose.addEventListener('click', closeInspector);

  const insMask = $('ins-mask');
  if (insMask) insMask.addEventListener('click', closeInspector);

  const cmdkMask = $('cmdk-mask');
  if (cmdkMask) cmdkMask.addEventListener('click', closeCmdk);

  const projSelect = $('project-filter');
  if (projSelect) {
    projSelect.addEventListener('change', () => {
      projectFilter = projSelect.value || '';
      renderSidebar(true);
      renderTopbar(true);
      renderComposer();
      if (projectFilter && activeView?.kind === 'coordinator' && activeView.projectId !== projectFilter) {
        void selectCoordinator(projectFilter);
      }
    });
  }

  const cmdkInput = $('cmdk-input');
  if (cmdkInput) {
    cmdkInput.addEventListener('input', () => {
      cmdkQuery = cmdkInput.value || '';
      cmdkIndex = 0;
      renderCmdk();
    });
    cmdkInput.addEventListener('keydown', event => {
      const list = getCommands();
      if (event.key === 'ArrowDown') {
        if (typeof event.preventDefault === 'function') event.preventDefault();
        cmdkIndex = list.length ? (cmdkIndex + 1) % list.length : 0;
        renderCmdk();
      } else if (event.key === 'ArrowUp') {
        if (typeof event.preventDefault === 'function') event.preventDefault();
        cmdkIndex = list.length ? (cmdkIndex - 1 + list.length) % list.length : 0;
        renderCmdk();
      } else if (event.key === 'Enter' && list[cmdkIndex]) {
        if (typeof event.preventDefault === 'function') event.preventDefault();
        const chosen = list[cmdkIndex];
        closeCmdk();
        chosen.run();
      } else if (event.key === 'Escape') {
        if (typeof event.preventDefault === 'function') event.preventDefault();
        closeCmdk();
      }
    });
  }

  const interruptBtn = $('interrupt-toggle');
  if (interruptBtn) {
    interruptBtn.addEventListener('click', () => {
      const target = resolveComposerTarget();
      if (!target.draftKey) return;
      const state = getComposerState(target.draftKey, true);
      if (state.sending) return;
      state.interruptCurrentTurn = !state.interruptCurrentTurn;
      pruneComposerState(target.draftKey);
      renderComposer();
      refreshDecisionGateHints();
    });
  }

  const mirrorChk = $('mirror-chk');
  if (mirrorChk) {
    mirrorChk.addEventListener('change', () => {
      const target = resolveComposerTarget();
      if (target.draftKey && target.canMirrorFeishu) {
        const state = getComposerState(target.draftKey, true);
        if (!state.sending) {
          state.mirrorToFeishu = Boolean(mirrorChk.checked);
          pruneComposerState(target.draftKey);
        }
      }
      refreshDecisionGateHints();
    });
  }

  const switchCoordBtn = $('composer-switch-coord');
  if (switchCoordBtn) {
    switchCoordBtn.addEventListener('click', () => {
      const target = resolveComposerTarget();
      if (!target.switchCoordAction) return;
      if (target.switchCoordAction.kind === 'scope') {
        setBusinessScope('coordinator');
        const input = $('composer-input');
        if (input && typeof input.focus === 'function') input.focus();
      } else if (target.switchCoordAction.kind === 'coordinator' && target.switchCoordAction.projectId) {
        void selectCoordinator(target.switchCoordAction.projectId);
      }
    });
  }

  const sendBtn = $('composer-send');
  if (sendBtn) sendBtn.addEventListener('click', () => { void submitComposer(); });

  const composerInput = $('composer-input');
  if (composerInput) {
    composerInput.addEventListener('keydown', event => {
      if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
        if (typeof event.preventDefault === 'function') event.preventDefault();
        void submitComposer();
      }
    });
    composerInput.addEventListener('input', () => {
      const target = resolveComposerTarget();
      if (target.draftKey) {
        const state = getComposerState(target.draftKey, true);
        if (!state.sending) {
          state.text = composerInput.value || '';
          if (state.error) state.error = '';
          pruneComposerState(target.draftKey);
        }
      }
      syncComposerHeight(composerInput);
      renderComposer();
    });
  }

  const scroller = $('stream-scroll');
  if (scroller) {
    scroller.addEventListener('scroll', () => {
      if (programmaticScroll) return;
      const topPos = scroller.scrollTop || 0;
      const dist = (scroller.scrollHeight || 0) - topPos - (scroller.clientHeight || 0);
      if (dist > 48) {
        if (followingBottom) {
          followingBottom = false;
          updateFollowUI();
        }
      } else if (!followingBottom || unreadCount > 0) {
        followingBottom = true;
        unreadCount = 0;
        updateFollowUI();
      }
      if (topPos <= HISTORY_PREFETCH_PX && historyHasMore && historyNextCursor && !historyLoading && !detailLoading) {
        void loadOlderHistory();
      }
    });
  }

  const jumpBtn = $('jump-btn');
  if (jumpBtn) jumpBtn.addEventListener('click', () => scrollStreamToBottom(true));

  if (typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) {
        renderRuntime();
        void refresh();
      }
    });
    document.addEventListener('keydown', event => {
      const key = String(event.key || '');
      if ((event.metaKey || event.ctrlKey) && key.toLowerCase() === 'k') {
        if (typeof event.preventDefault === 'function') event.preventDefault();
        if (cmdkOpen) closeCmdk();
        else openCmdk();
        return;
      }
      if (key === 'Escape') {
        if (cmdkOpen) closeCmdk();
        else if (inspectorOpen) closeInspector();
        return;
      }
      const tag = document.activeElement?.tagName;
      const editing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
      if (!editing && key === '[') {
        toggleSidebar();
      }
    });
  }

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('beforeunload', () => {
      abortDetailRequests();
      closeActiveStream();
    });
  }
}

initTheme();
initSidebarWidth();
renderCmdk();
renderInspector();
bindEvents();
refresh();
if (typeof window !== 'undefined' && typeof window.setInterval === 'function') {
  window.setInterval(() => {
    if (typeof document !== 'undefined' && document.hidden) return;
    renderRuntime();
    refresh();
  }, SNAPSHOT_POLL_MS);
}
`;
