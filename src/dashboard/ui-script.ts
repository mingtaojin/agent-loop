export const dashboardScript = String.raw`
'use strict';

const $ = id => document.getElementById(id);

const THEME_STORAGE_KEY = 'agent-loop-workbench-theme';
const DRAWER_WIDTH_STORAGE_KEY = 'agent-loop-drawer-width';
const DEFAULT_DRAWER_WIDTH = 760;
const MIN_DRAWER_WIDTH = 420;
const THEME_ORDER = ['dark', 'graphite', 'light'];
const THEME_LABELS = {
  dark: '暖炭阅读',
  graphite: '柔雾石墨',
  light: '极简浅色',
};

const EFFORT_META = {
  none: { label: '关闭', code: 'none', desc: '关闭扩展思考，极致响应速度' },
  minimal: { label: '极低', code: 'minimal', desc: '轻量思考，适合简单指令与确认' },
  low: { label: '低', code: 'low', desc: '快速确认与简单问答，响应最快' },
  medium: { label: '中', code: 'medium', desc: '日常研发与常规排查，速度与质量均衡' },
  high: { label: '高', code: 'high', desc: '复杂缺陷定位、根因分析与方案设计' },
  xhigh: { label: '极高', code: 'xhigh', desc: '深度疑难攻关与跨模块严密推演' },
  default: { label: '默认', code: 'default', desc: '沿用模型默认推理配置' },
};

const SNAPSHOT_POLL_MS = 2000;
const ACTOR_PAGE_LIMIT = 80;
const BUSINESS_PAGE_LIMIT = 120;
const DETAIL_CACHE_LIMIT = 10;
const ARCHIVED_INITIAL_LIMIT = 30;
const ARCHIVED_PAGE_STEP = 60;
const CMDK_RENDER_LIMIT = 80;
const MAX_L3_EVENTS = 500;

const STATUS_ORDER = [
  'needs_decision',
  'blocked',
  'in_progress',
  'queued_waiting',
  'archived',
];

const ACTIVE_BOARD_STATUSES = [
  'needs_decision',
  'blocked',
  'in_progress',
  'queued_waiting',
];

const CLOSURE_OUTCOME_LABELS = {
  delivered: '已交付',
  handed_off: '已转交',
  not_needed: '无需处理',
  abandoned: '已放弃',
};

const WAITING_CATEGORY_LABELS = {
  dependency: '等前置任务',
  resource: '等环境/槽位',
  merge_batch: '等合流发版',
  external: '等外部/同事',
  other: '等待条件',
};

const WAITING_FILTER_BUCKETS = [
  { key: 'cat:resource', label: '等环境/槽位' },
  { key: 'cat:merge_batch', label: '等合流发版' },
  { key: 'cat:external', label: '等外部/同事' },
  { key: 'cat:dependency', label: '等前置任务' },
  { key: 'cat:other', label: '等待条件' },
  { key: 'sub:awaiting_coordinator', label: '待协调者推进' },
  { key: 'sub:pending_dispatch', label: '待派发' },
  { key: 'unclassified', label: '等待中' },
];

const CLOSURE_OUTCOME_OPTIONS = [
  { value: 'delivered', label: '已交付' },
  { value: 'handed_off', label: '已转交' },
  { value: 'not_needed', label: '无需处理' },
  { value: 'abandoned', label: '已放弃' },
];

const STATUS_META = {
  needs_decision: { key: 'needs_decision', rank: 5, label: '待拍板 / 需审批', short: '待拍板/审批', tone: 'warn', hint: '需要你确认方案、授权或审批执行' },
  blocked:        { key: 'blocked',        rank: 4, label: '异常 / 卡顿阻塞', short: '异常/阻塞',   tone: 'err',  hint: '失败、投递屏障、看门狗卡顿或声明阻塞' },
  in_progress:    { key: 'in_progress',    rank: 3, label: '推进中',         short: '推进中',     tone: 'calm', hint: '正常自主推进' },
  queued_waiting: { key: 'queued_waiting', rank: 2, label: '排队 / 等待条件', short: '排队/等待',   tone: 'calm', hint: '等待前置任务、待派发、定时唤醒或等待协调者推进' },
  archived:       { key: 'archived',       rank: 1, label: '已归档',         short: '已归档',     tone: 'calm', hint: '已交付、已转交、无需处理或已放弃' },
};

const DISPOSITION_LABELS = {
  delivered: '已投递',
  sent: '已发送',
  pending: '排队中',
  sending: '发送中',
  delivering: '投递中',
  held: '已暂存待恢复',
  uncertain_barrier: '未确认投递屏障',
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
let supView = {
  counts: { needs_decision: 0, blocked: 0, in_progress: 0, queued_waiting: 0, archived: 0 },
  items: [],
  coordinators: [],
  workerSlots: { nodes: [], sharedQueue: [] },
  recentReceipts: [],
};
let snapshotIndex = {
  taskById: new Map(),
  projectById: new Map(),
  businessById: new Map(),
  itemById: new Map(),
};

let theme = 'dark';
let projectFilter = '';
let statusFilter = '';
let kindFilter = 'all';
let onlyPending = false;
let searchQuery = '';
let viewMode = 'list';
let waitingSubFilter = 'all';
let archivedOpen = false;
let archivedRenderLimit = ARCHIVED_INITIAL_LIMIT;

let expandedItemId = null;
let rapidClearMode = false;

let drawerTarget = null;
let drawerTab = 'overview';
let drawerWidth = DEFAULT_DRAWER_WIDTH;
let drawerWide = false;
let unifiedStreamFilter = 'all';
let focusChatMode = false;
let drawerRequestToken = 0;
let drawerAbortController = null;
let historyAbortController = null;
let drawerLoading = false;
let drawerError = '';
let drawerDetail = null;
let l3Scope = 'all';
let l3Events = [];
let l3IndexById = new Map();
let l3Cursor = '';
let l3HasMore = false;
let l3NextCursor = null;
let l3LoadingOlder = false;
let l3HistoryError = '';
let l3ExpandTools = false;
let l3FollowBottom = false;
let stream = null;
let streamState = 'idle';

let composerSelectedTargetKey = '';
let composerPinnedHistoryWorkerId = null;
let effortPopoverState = null;
let openModalName = null;
let cmdkQuery = '';
let cmdkIndex = 0;
let rulesModalState = {
  projectId: '',
  tab: 'rules',
  query: '',
  archivedLimit: 30,
  loading: false,
  error: '',
  data: null,
  editor: null,
  archiving: null,
};
let triageModalState = {
  projectId: '',
  loading: false,
  error: '',
  data: null,
};
let toastTimer = null;
let noticeMessage = '';
let noticeRight = '';
let noticeIsError = false;

const inFlightActions = new Set();
const localReceipts = [];
const dismissedReceiptIds = new Set();
const externalClosedDecisions = new Map();
const decisionDrafts = new Map();
const manualArchiveDrafts = new Map();
const questionDrafts = new Map();
const incidentDrafts = new Map();
const composerStates = new Map();
const optimisticDirectMessages = new Map();
const expandedPriorDrawers = new Set();
const livePlans = new Map();
const detailCache = new Map();
const openToolGroups = new Set();
const closedToolGroups = new Set();
const openDetailKeys = new Set();
const scrollFollowStates = new Map();

let forceUnifiedScrollBottom = false;
let lastRenderedStreamScope = '';
let lastDrawerHeadSig = '';
let lastDrawerBodySig = '';
let lastDrawerFootSig = '';
let lastBoardHostSig = '';
let lastCoordModalSig = '';

function drawerTargetKey() {
  if (!drawerTarget) return '';
  return drawerTarget.kind === 'business'
    ? 'biz:' + drawerTarget.businessTaskId
    : 'actor:' + drawerTarget.taskId;
}

function clearDrawerRenderSigs() {
  lastDrawerHeadSig = '';
  lastDrawerBodySig = '';
  lastDrawerFootSig = '';
}

function getScrollFollowState(key, defaultSticky) {
  let state = scrollFollowStates.get(key);
  if (!state) {
    state = {
      stickyBottom: Boolean(defaultSticky),
      savedScrollTop: 0,
      lastCount: 0,
      hasUnseenNew: false,
      initialized: false,
    };
    scrollFollowStates.set(key, state);
  }
  return state;
}

function isNearBottom(el, threshold) {
  if (!el) return true;
  const tol = threshold === undefined ? 36 : threshold;
  const sh = Number(el.scrollHeight) || 0;
  const ch = Number(el.clientHeight) || 0;
  if (sh <= 0 || ch <= 0) return true;
  const st = Number(el.scrollTop) || 0;
  return (sh - ch - st) <= tol;
}

function hasActiveSelectionInside(container) {
  if (!container || typeof window === 'undefined' || typeof window.getSelection !== 'function') return false;
  try {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed) return false;
    const text = typeof sel.toString === 'function' ? String(sel.toString() || '') : '';
    if (!text.trim()) return false;
    const inside = n => {
      if (!n || typeof container.contains !== 'function') return false;
      if (container.contains(n)) return true;
      return Boolean(n.parentNode && container.contains(n.parentNode));
    };
    return inside(sel.anchorNode) || inside(sel.focusNode);
  } catch {
    return false;
  }
}

function findFirstByClass(root, className) {
  if (!root) return null;
  if (typeof root.querySelector === 'function') {
    return root.querySelector('.' + className);
  }
  const stack = [...(root.childNodes || [])];
  while (stack.length > 0) {
    const cur = stack.shift();
    if (!cur) continue;
    const cls = cur.className ? String(cur.className).split(/\s+/) : [];
    if (cls.includes(className)) return cur;
    if (cur.childNodes && cur.childNodes.length) {
      stack.push(...cur.childNodes);
    }
  }
  return null;
}

function findByIdInside(root, id) {
  if (root) {
    if (typeof root.querySelector === 'function') {
      const found = root.querySelector('#' + id);
      if (found) return found;
    } else {
      const stack = [...(root.childNodes || [])];
      while (stack.length > 0) {
        const cur = stack.shift();
        if (!cur) continue;
        if (cur.id === id) return cur;
        if (cur.childNodes && cur.childNodes.length) {
          stack.push(...cur.childNodes);
        }
      }
    }
  }
  return $(id);
}

function bindPersistentDetails(det, key) {
  if (!det || !key) return;
  det.dataset.detailKey = key;
  det.open = openDetailKeys.has(key);
  det.addEventListener('toggle', () => {
    if (det.open) openDetailKeys.add(key);
    else openDetailKeys.delete(key);
  });
}

function node(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined && text !== null) el.textContent = String(text);
  return el;
}

function textNode(text) {
  if (typeof document.createTextNode === 'function') {
    return document.createTextNode(String(text));
  }
  return node('span', '', text);
}

function appendInlineMarkdown(parent, rawText) {
  const text = String(rawText || '');
  const tokenRe = /\x60([^\x60]+)\x60|\[([^\]]+)\]\(([^)\s]+)\)|\*\*([^*]+)\*\*/g;
  let lastIdx = 0;
  let match;
  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIdx) {
      parent.append(textNode(text.slice(lastIdx, match.index)));
    }
    if (match[1] !== undefined) {
      parent.append(node('code', 'md-code', match[1]));
    } else if (match[2] !== undefined && match[3] !== undefined) {
      const label = match[2];
      const safe = safeHttpUrl(match[3]);
      if (safe) {
        const a = node('a', 'md-link', label);
        a.href = safe;
        a.target = '_blank';
        a.rel = 'noreferrer';
        parent.append(a);
      } else {
        parent.append(node('code', 'md-code', label));
      }
    } else if (match[4] !== undefined) {
      const strong = node('strong', '');
      appendInlineMarkdown(strong, match[4]);
      parent.append(strong);
    }
    lastIdx = tokenRe.lastIndex;
  }
  if (lastIdx < text.length) {
    parent.append(textNode(text.slice(lastIdx)));
  }
}

function renderSafeMarkdown(rawText) {
  const frag = document.createDocumentFragment();
  const lines = String(rawText || '').replace(/\r\n/g, '\n').split('\n');
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    if (/^\s*\x60\x60\x60/.test(line)) {
      i++;
      const codeLines = [];
      while (i < lines.length && !/^\s*\x60\x60\x60\s*$/.test(lines[i])) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length && /^\s*\x60\x60\x60\s*$/.test(lines[i])) i++;
      const pre = node('pre', 'md-pre');
      pre.append(node('code', '', codeLines.join('\n')));
      frag.append(pre);
      continue;
    }

    if (!line.trim()) {
      i++;
      continue;
    }

    if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)) {
      frag.append(node('hr', 'md-hr'));
      i++;
      continue;
    }

    const headingMatch = /^\s*(#{1,4})\s+(.+?)\s*$/.exec(line);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const h = node('div', 'md-h md-h' + level);
      appendInlineMarkdown(h, headingMatch[2]);
      frag.append(h);
      i++;
      continue;
    }

    if (/^\s*>\s?/.test(line)) {
      const bq = node('blockquote', 'md-quote');
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        const qLine = lines[i].replace(/^\s*>\s?/, '');
        const p = node('p', 'md-p');
        appendInlineMarkdown(p, qLine);
        bq.append(p);
        i++;
      }
      frag.append(bq);
      continue;
    }

    if (/^\s*[-*]\s+/.test(line)) {
      const ul = node('ul', 'md-list');
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
        const li = node('li', '');
        appendInlineMarkdown(li, lines[i].replace(/^\s*[-*]\s+/, ''));
        ul.append(li);
        i++;
      }
      frag.append(ul);
      continue;
    }

    if (/^\s*\d+\.\s+/.test(line)) {
      const ol = node('ol', 'md-list');
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        const li = node('li', '');
        appendInlineMarkdown(li, lines[i].replace(/^\s*\d+\.\s+/, ''));
        ol.append(li);
        i++;
      }
      frag.append(ol);
      continue;
    }

    const paraLines = [];
    while (
      i < lines.length
      && lines[i].trim()
      && !/^\s*\x60\x60\x60/.test(lines[i])
      && !/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(lines[i])
      && !/^\s*(#{1,4})\s+/.test(lines[i])
      && !/^\s*>\s?/.test(lines[i])
      && !/^\s*[-*]\s+/.test(lines[i])
      && !/^\s*\d+\.\s+/.test(lines[i])
    ) {
      paraLines.push(lines[i]);
      i++;
    }
    const p = node('p', 'md-p');
    paraLines.forEach((pLine, idx) => {
      if (idx > 0) p.append(node('br', ''));
      appendInlineMarkdown(p, pLine);
    });
    frag.append(p);
  }

  return frag;
}

function setCssVar(el, name, value) {
  if (!el || !el.style) return;
  if (typeof el.style.setProperty === 'function') {
    el.style.setProperty(name, value);
  } else {
    el.style[name] = value;
  }
}

function getViewportWidth() {
  return (typeof window !== 'undefined' && typeof window.innerWidth === 'number' && window.innerWidth > 0)
    ? window.innerWidth
    : 1440;
}

function getViewportHeight() {
  return (typeof window !== 'undefined' && typeof window.innerHeight === 'number' && window.innerHeight > 0)
    ? window.innerHeight
    : 900;
}

function copyTextToClipboard(val, label) {
  try {
    if (typeof navigator !== 'undefined' && navigator && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      void navigator.clipboard.writeText(String(val)).catch(() => {});
    }
  } catch {}
  showToast('已复制：' + (label || val));
}

function clampDrawerWidth(px) {
  const vw = getViewportWidth();
  const maxW = Math.max(MIN_DRAWER_WIDTH, Math.min(Math.round(vw * 0.92), vw - 260));
  return Math.round(Math.min(maxW, Math.max(MIN_DRAWER_WIDTH, Number(px) || DEFAULT_DRAWER_WIDTH)));
}

function defaultDrawerWidthPx() {
  return clampDrawerWidth(Math.min(DEFAULT_DRAWER_WIDTH, Math.round(getViewportWidth() * 0.64)));
}

function applyDrawerWidth(px, persist) {
  const w = clampDrawerWidth(px);
  drawerWidth = w;
  drawerWide = w >= 940;
  const dr = $('detail-drawer');
  if (dr) {
    setCssVar(dr, '--drawer-width', w + 'px');
    setClass(dr, 'full', drawerWide);
  }
  if (persist) {
    try {
      if (typeof localStorage !== 'undefined' && localStorage && typeof localStorage.setItem === 'function') {
        localStorage.setItem(DRAWER_WIDTH_STORAGE_KEY, String(w));
      }
    } catch {}
  }
}

function initDrawerWidth() {
  let saved = null;
  try {
    if (typeof localStorage !== 'undefined' && localStorage && typeof localStorage.getItem === 'function') {
      const raw = Number(localStorage.getItem(DRAWER_WIDTH_STORAGE_KEY));
      if (Number.isFinite(raw) && raw >= MIN_DRAWER_WIDTH) saved = raw;
    }
  } catch {}
  applyDrawerWidth(saved !== null ? saved : defaultDrawerWidthPx(), false);
}

const DELIVERABLE_KIND_LABELS = {
  pr: 'PR',
  issue: 'Issue',
  branch: '分支',
  commit: '提交',
  ci: 'CI',
  release: 'Release',
  file: '文件',
  link: '链接',
  note: '交付项',
};

function formatStructuredDeliverable(item) {
  if (!item || typeof item !== 'object') return null;
  const kind = String(item.kind || '').trim();
  const ref = String(item.ref || '').trim();
  const label = String(item.label || '').trim();
  if (!kind || !ref || !label) return null;
  const kindLabel = DELIVERABLE_KIND_LABELS[kind] || '交付项';
  const url = typeof item.url === 'string' && /^https?:\/\//i.test(item.url) ? item.url : null;
  const meta = typeof item.meta === 'string' ? item.meta.trim() : '';
  return {
    kind,
    kindLabel,
    label,
    sub: meta,
    url,
    copyValue: url ? null : ref,
    tooltip: ref,
    dedupKey: kind + ':' + ref,
  };
}

function renderSemanticArtifactChip(refItem) {
  const isLink = Boolean(refItem.url);
  const chip = node(isLink ? 'a' : 'button', 'artifact-chip' + (isLink ? ' link' : ''));
  if (isLink) {
    chip.href = refItem.url;
    chip.target = '_blank';
    chip.rel = 'noreferrer';
  } else {
    chip.type = 'button';
    chip.addEventListener('click', () => copyTextToClipboard(refItem.copyValue || refItem.label, refItem.label));
  }
  chip.title = refItem.tooltip || refItem.copyValue || refItem.label;
  chip.dataset.refKind = refItem.kind;
  chip.append(node('span', 'art-kind ' + refItem.kind, refItem.kindLabel));
  chip.append(node('span', 'art-label', refItem.label));
  if (refItem.sub) chip.append(node('span', 'art-sub', refItem.sub));
  chip.append(node('span', 'art-act', isLink ? '↗' : '复制'));
  return chip;
}

function formatProjectCoordinatorLabel(projLabel) {
  const clean = String(projLabel || '').trim();
  if (!clean) return '';
  return /协调者$/.test(clean) ? clean : clean + ' 项目协调者';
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

function pad2(n) {
  return n < 10 ? '0' + n : String(n);
}

function currentNow() {
  return snapshot && typeof snapshot.now === 'number'
    ? snapshot.now + Math.max(0, Date.now() - snapshotReceivedAt)
    : Date.now();
}

function formatClock(ms) {
  if (ms === null || ms === undefined) return '--:--:--';
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '--:--:--';
  return pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
}

function formatClockHM(ms) {
  if (ms === null || ms === undefined) return '--:--';
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '--:--';
  return pad2(d.getHours()) + ':' + pad2(d.getMinutes());
}

function formatDurationShort(ms) {
  const safe = Math.max(0, Math.floor(ms || 0));
  if (safe < 60_000) return Math.max(1, Math.floor(safe / 1000)) + 's';
  const mins = Math.floor(safe / 60_000);
  if (mins < 60) return mins + 'm';
  const hrs = Math.floor(mins / 60);
  const remMin = mins % 60;
  if (hrs < 24) return remMin > 0 ? hrs + 'h' + remMin + 'm' : hrs + 'h';
  const days = Math.floor(hrs / 24);
  const remHr = hrs % 24;
  return remHr > 0 ? days + 'd' + remHr + 'h' : days + 'd';
}

function formatRelativeTime(ms) {
  if (ms === null || ms === undefined) return '未知';
  const diff = Math.max(0, currentNow() - ms);
  if (diff < 10_000) return '刚刚';
  return formatDurationShort(diff) + '前';
}

function formatAgingLabel(sup, item) {
  if (!sup || sup.agingSinceAt === null || sup.agingSinceAt === undefined) return '';
  if (sup.status === 'archived') return formatClockHM(sup.agingSinceAt);
  const dur = formatDurationShort(currentNow() - sup.agingSinceAt);
  if (sup.subStatus === 'watchdog_hard_stall' || sup.subStatus === 'watchdog_warn_stall') return '卡顿 ' + dur;
  if (sup.subStatus === 'slot_queued') return '排队 ' + dur;
  if (sup.subStatus === 'awaiting_coordinator') {
    return (item?.idleActiveWorkerCount || 0) > 0 ? '闲置 ' + dur : '已完工 ' + dur;
  }
  return '已等 ' + dur;
}

function formatRemaining(expiresAt) {
  if (!expiresAt) return '';
  const diff = expiresAt - currentNow();
  if (diff <= 0) return '即将过期';
  return '剩余 ' + formatDurationShort(diff);
}

function safeHttpUrl(url) {
  return typeof url === 'string' && /^https?:\/\//i.test(url) ? url : null;
}

const WATCH_REMOTE_STATE_DISPLAY = {
  merged: { stateLabel: '已合并', tone: 'ok' },
  closed: { stateLabel: '已关闭', tone: 'ok' },
  draft: { stateLabel: '草稿', tone: 'calm' },
  open: { stateLabel: '开启', tone: 'info' },
};

function summarizeWatchForUi(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const repository = String(raw.repository || '').trim();
  const number = Number(raw.number || 0);
  const ref = String(raw.ref || (repository && number ? repository + '#' + number : '')).trim();
  if (!ref) return null;
  const repoShort = repository ? (repository.split('/').pop() || repository) : ref.split('#')[0];
  const shortLabel = raw.shortLabel || (number > 0 ? repoShort + '#' + number : ref);
  const syncStatus = String(raw.syncStatus || 'pending');
  const remoteState = raw.remoteState || null;
  let stateLabel = raw.stateLabel;
  let tone = raw.tone;
  if (!stateLabel || !tone) {
    const display = syncStatus === 'error'
      ? { stateLabel: '同步异常', tone: 'err' }
      : (remoteState && WATCH_REMOTE_STATE_DISPLAY[remoteState])
        ? WATCH_REMOTE_STATE_DISPLAY[remoteState]
        : { stateLabel: '待同步', tone: 'warn' };
    stateLabel = stateLabel || display.stateLabel;
    tone = tone || display.tone;
  }
  return {
    ref,
    shortLabel,
    repository,
    number,
    kind: raw.kind || 'unknown',
    syncStatus,
    remoteState,
    stateLabel,
    tone,
    url: typeof raw.url === 'string' ? raw.url : '',
    title: typeof raw.title === 'string' ? raw.title.trim() : '',
    lastSyncedAt: raw.lastSyncedAt ?? null,
    lastError: typeof raw.lastError === 'string' && raw.lastError.trim() ? raw.lastError.trim() : null,
  };
}

function formatWatchTooltip(w) {
  return w.ref + (w.title ? ' — ' + w.title : '') + '（' + w.stateLabel + (w.lastError ? '：' + w.lastError : '') + '）';
}

function formatWatchKindPrefix(kind) {
  if (kind === 'pull_request') return 'PR ';
  if (kind === 'issue') return 'Issue ';
  return '';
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

function isInteractive() {
  return Boolean(snapshot && snapshot.interactive === true);
}

function getHeaderValue(headers, name) {
  if (!headers) return '';
  if (typeof headers.get === 'function') return headers.get(name) || headers.get(name.toLowerCase()) || '';
  return headers[name] || headers[name.toLowerCase()] || '';
}

function applyTheme(next) {
  theme = THEME_ORDER.includes(next) ? next : 'dark';
  const root = document.documentElement;
  if (root && typeof root.setAttribute === 'function') {
    root.setAttribute('data-theme', theme);
  }
  const btn = $('theme-btn');
  if (btn) btn.title = '当前主题：' + THEME_LABELS[theme] + '（点击切换）';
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
  if (openModalName === 'cmdk') renderCmdk();
}

function toggleTheme() {
  const idx = (THEME_ORDER.indexOf(theme) + 1) % THEME_ORDER.length;
  setTheme(THEME_ORDER[idx]);
}

function parsePlanText(raw) {
  try {
    const parsed = JSON.parse(String(raw || ''));
    if (!parsed || !Array.isArray(parsed.steps)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function effectiveActorPlan(actor) {
  if (!actor) return null;
  const live = livePlans.get(actor.id);
  const persisted = actor.currentPlan || null;
  if (!live) return persisted;
  if (!persisted) return live;
  return (live.updatedAt || 0) >= (persisted.updatedAt || 0) ? live : persisted;
}

function closureOutcomeLabelText(outcome) {
  return CLOSURE_OUTCOME_LABELS[outcome] || '已交付';
}

function isWorkerSuperseded(w) {
  if (!w) return false;
  if (w.formalCompletion === 'superseded') return true;
  if (w.completion?.kind === 'completed' && w.completion.outcome === 'superseded') return true;
  if (w.lifecycle?.kind === 'completed' && w.lifecycle.outcome === 'superseded') return true;
  return w.supervisory?.subStatus === 'superseded';
}

function fallbackActorSupervisory(actor) {
  if (actor && actor.supervisory) return actor.supervisory;
  const comp = actor?.formalCompletion || (actor?.lifecycle?.kind === 'completed' ? actor.lifecycle.outcome : 'active');
  if (comp === 'superseded') {
    return { status: 'archived', subStatus: 'superseded', subLabel: '已被替代', rank: 1, tone: 'calm', requiresTriage: false, agingSinceAt: actor?.updatedAt || null, detail: null };
  }
  const reqs = actor?.pendingRequests || actor?.requests || [];
  if (reqs.length > 0) {
    const r = reqs[0];
    const subStatus = r.kind === 'approval' ? 'approval' : r.kind === 'permissions' ? 'permissions' : r.kind === 'question' ? 'question' : 'native_request';
    const subLabel = subStatus === 'approval' ? '执行审批' : subStatus === 'permissions' ? '权限确认' : subStatus === 'question' ? '等待回答' : '待处理请求';
    return { status: 'needs_decision', subStatus, subLabel, rank: 5, tone: 'warn', requiresTriage: true, agingSinceAt: actor?.updatedAt || null, detail: r.prompt || '' };
  }
  const openDecs = (actor?.openDecisions || []).filter(d => !d.status || d.status === 'open');
  if (openDecs.length > 0) {
    return { status: 'needs_decision', subStatus: 'decision', subLabel: openDecs.length > 1 ? '待拍板 (' + openDecs.length + ')' : '待你拍板', rank: 5, tone: 'warn', requiresTriage: true, agingSinceAt: openDecs[0].createdAt || actor?.updatedAt || null, detail: openDecs[0].title || '' };
  }
  if ((actor?.uncertainBarrierCount || 0) > 0) {
    return { status: 'blocked', subStatus: 'uncertain_barrier', subLabel: '投递屏障', rank: 4, tone: 'err', requiresTriage: true, agingSinceAt: actor?.updatedAt || null, detail: '存在未确认投递屏障' };
  }
  const isDone = comp === 'delivered' || comp === 'terminated' || comp === 'superseded';
  if (!isDone && (actor?.status === 'failed' || actor?.executionStatus === 'failed')) {
    return { status: 'blocked', subStatus: 'failed', subLabel: '执行失败', rank: 4, tone: 'err', requiresTriage: true, agingSinceAt: actor?.updatedAt || null, detail: actor?.recovery?.lastError || actor?.reason || '执行异常' };
  }
  if (!isDone && actor?.status === 'paused') {
    return { status: 'blocked', subStatus: 'paused', subLabel: '已暂停', rank: 4, tone: 'err', requiresTriage: true, agingSinceAt: actor?.updatedAt || null, detail: actor?.reason || '执行者已暂停' };
  }
  const wd = actor?.watchdog || actor?.operational?.stall || null;
  if (!isDone && wd && wd.level === 'interrupted') {
    return { status: 'blocked', subStatus: 'watchdog_interrupted', subLabel: '超时已中断', rank: 4, tone: 'err', requiresTriage: true, agingSinceAt: wd.interruptedAt || actor?.updatedAt || null, detail: wd.message || wd.detail || '超时已中断' };
  }
  if (actor?.status === 'running' || actor?.executionStatus === 'running') {
    if (wd && wd.level === 'hard_warn') {
      return { status: 'blocked', subStatus: 'watchdog_hard_stall', subLabel: '严重卡顿', rank: 4, tone: 'err', requiresTriage: true, agingSinceAt: wd.sinceAt || actor?.updatedAt || null, detail: wd.message || wd.detail || '严重卡顿' };
    }
    if (wd && wd.level === 'warn') {
      return { status: 'blocked', subStatus: 'watchdog_warn_stall', subLabel: '疑似卡顿', rank: 4, tone: 'warn', requiresTriage: false, agingSinceAt: wd.sinceAt || actor?.updatedAt || null, detail: wd.message || wd.detail || '疑似卡顿' };
    }
    return { status: 'in_progress', subStatus: 'running', subLabel: '推进中', rank: 3, tone: 'calm', requiresTriage: false, agingSinceAt: null, detail: null };
  }
  if (isDone) {
    return { status: 'archived', subStatus: comp, subLabel: comp === 'delivered' ? '已交付' : comp === 'superseded' ? '已被替代' : '已终止', rank: 1, tone: 'calm', requiresTriage: false, agingSinceAt: actor?.updatedAt || null, detail: null };
  }
  return { status: 'queued_waiting', subStatus: actor?.status === 'pending' ? 'pending_dispatch' : 'waiting_input', subLabel: actor?.status === 'pending' ? '待启动' : '运行等待', rank: 2, tone: 'calm', requiresTriage: false, agingSinceAt: null, detail: null };
}

function buildFallbackSupervisory(snap) {
  const counts = { needs_decision: 0, blocked: 0, in_progress: 0, queued_waiting: 0, archived: 0 };
  const items = [];
  const taskById = new Map();
  for (const t of snap?.tasks || []) taskById.set(t.id, t);
  const projectById = new Map();
  for (const p of snap?.projects || []) {
    projectById.set(p.id, p);
    for (const t of p.tasks || []) if (!taskById.has(t.id)) taskById.set(t.id, t);
  }
  const assignedWorkers = new Set();

  for (const biz of snap?.businessTasks || []) {
    const workerCards = (biz.workers || []).map(w => {
      assignedWorkers.add(w.id);
      return taskById.get(w.id) || w;
    });
    const openDecs = (biz.openDecisions || []).filter(d => !d.status || d.status === 'open');
    let sup = biz.supervisory || null;
    if (!sup) {
      if (biz.declaredStatus === 'closed') {
        const outcome = biz.closureOutcome || 'delivered';
        sup = { status: 'archived', subStatus: outcome, subLabel: closureOutcomeLabelText(outcome), rank: 1, tone: 'calm', requiresTriage: false, agingSinceAt: biz.statusUpdatedAt || biz.updatedAt, detail: biz.summary || '' };
      } else if (openDecs.length > 0) {
        sup = { status: 'needs_decision', subStatus: 'decision', subLabel: '待你拍板', rank: 5, tone: 'warn', requiresTriage: true, agingSinceAt: openDecs[0].createdAt || biz.updatedAt, detail: openDecs[0].title };
      } else if (biz.declaredStatus === 'blocked') {
        sup = { status: 'blocked', subStatus: 'declared_blocked', subLabel: '已阻塞', rank: 4, tone: 'err', requiresTriage: true, agingSinceAt: biz.statusUpdatedAt || biz.updatedAt, detail: biz.statusNote || '' };
      } else if (biz.declaredStatus === 'waiting') {
        const waitCat = biz.waitingCategory || null;
        const waitSum = String(biz.waitingSummary || '').trim();
        sup = {
          status: 'queued_waiting',
          subStatus: 'waiting',
          subLabel: (waitCat && WAITING_CATEGORY_LABELS[waitCat]) || '等待中',
          rank: 2,
          tone: 'calm',
          requiresTriage: false,
          agingSinceAt: biz.statusUpdatedAt || biz.updatedAt,
          detail: waitSum || biz.statusNote || '',
        };
      } else {
        const views = workerCards.map(fallbackActorSupervisory);
        const top = views.slice().sort((a, b) => b.rank - a.rank)[0] || null;
        const idleActiveCnt = workerCards.filter(w => w.lifecycle?.kind !== 'completed' && w.status !== 'running' && w.executionStatus !== 'running').length;
        if (!top) {
          sup = { status: 'queued_waiting', subStatus: 'pending_dispatch', subLabel: '待派发', rank: 2, tone: 'calm', requiresTriage: false, agingSinceAt: biz.updatedAt, detail: '尚未委派执行者' };
        } else if (views.every(v => v.status === 'archived')) {
          sup = { status: 'queued_waiting', subStatus: 'awaiting_coordinator', subLabel: '待协调者推进', rank: 2, tone: 'calm', requiresTriage: false, agingSinceAt: biz.updatedAt, detail: '全部执行者已收口，等待协调者汇总、派发下一步或关闭任务' };
        } else if (idleActiveCnt > 0 && top.status === 'queued_waiting' && top.subStatus === 'waiting_input') {
          sup = { status: 'queued_waiting', subStatus: 'awaiting_coordinator', subLabel: '待协调者推进', rank: 2, tone: 'calm', requiresTriage: false, agingSinceAt: biz.updatedAt, detail: '在用执行者已停下，等待协调者推进或收口' };
        } else {
          sup = top;
        }
      }
    }
    const nonSuperseded = workerCards.filter(w => !isWorkerSuperseded(w));
    const primary = nonSuperseded[0] || workerCards[0] || null;
    const reqWorker = workerCards.find(w => !isWorkerSuperseded(w) && (w.pendingRequests || []).length > 0) || null;
    let inlineAction = null;
    if (sup.status === 'needs_decision' && openDecs[0]) {
      const d = openDecs[0];
      inlineAction = { kind: 'decision', decisionId: d.id, projectId: biz.projectId, businessTaskId: biz.id, coordinatorTaskId: biz.owner?.taskId || '', title: d.title, summary: d.summary || '', options: d.options || [], createdAt: d.createdAt || biz.updatedAt, feishuBound: true };
    } else if (sup.status === 'needs_decision' && reqWorker && reqWorker.pendingRequests?.[0]) {
      const r = reqWorker.pendingRequests[0];
      inlineAction = r.kind === 'question'
        ? { kind: 'native_question', actorId: reqWorker.id, actorTitle: reqWorker.title, requestId: r.id, prompt: r.prompt, threadId: r.threadId, turnId: r.turnId, connectionEpoch: r.connectionEpoch, observedAt: reqWorker.updatedAt || Date.now() }
        : { kind: 'native_approval', actorId: reqWorker.id, actorTitle: reqWorker.title, requestId: r.id, requestKind: r.kind, prompt: r.prompt, threadId: r.threadId, turnId: r.turnId, connectionEpoch: r.connectionEpoch, expiresAt: null, channelMode: 'workbench', chatId: null, observedAt: reqWorker.updatedAt || Date.now() };
    } else if (sup.status === 'blocked' && sup.subStatus !== 'declared_blocked' && primary) {
      inlineAction = { kind: 'incident', subKind: sup.subStatus || 'failed', actorId: primary.id, actorTitle: primary.title, coordinatorTaskId: biz.owner?.taskId || null, projectId: biz.projectId, businessTaskId: biz.id, status: primary.status, executionStatus: primary.executionStatus, barrierCount: primary.uncertainBarrierCount || 0, recoveryAttempts: primary.recovery?.attempts || 0, detail: sup.detail || '', stuckTool: primary.watchdog?.stuckTool || null, currentStepTitle: primary.currentPlan?.currentStepTitle || null, sinceAt: sup.agingSinceAt || biz.updatedAt };
    }
    const summaryText = biz.decisionSummary?.text || biz.waitingSummary || biz.summary || sup.detail || biz.rollup?.note || '推进中';
    const sourceLabel = biz.source?.kind === 'issue'
      ? 'GitHub #' + biz.source.number
      : biz.source?.kind === 'user_input'
        ? '用户输入'
        : biz.source?.kind === 'worker_report'
          ? '执行者回报'
          : '手动建档';
    const activeDepTitles = (biz.dependencies || []).filter(dep => dep.satisfiedAt === null).map(dep => dep.title || dep.taskId);
    items.push({
      id: 'biz:' + biz.id,
      kind: 'business_task',
      projectId: biz.projectId,
      projectName: biz.project?.name || projectById.get(biz.projectId)?.name || '',
      businessTaskId: biz.id,
      actorId: primary?.id || biz.owner?.taskId || '',
      coordinatorTaskId: biz.owner?.taskId || null,
      title: biz.title,
      sourceLabel,
      sourceUrl: biz.source?.kind === 'issue' ? biz.source.url : null,
      version: biz.version || 1,
      supervisory: sup,
      decisionSummary: biz.decisionSummary || { text: summaryText, sourceKind: 'fallback', sourceLabel: '状态摘要', updatedAt: biz.updatedAt || null },
      node: primary?.execution ? primary.execution.node : (primary?.threadNode || null),
      backend: primary?.execution?.backend || primary?.threadBackend || null,
      model: primary?.execution?.model || null,
      ...(primary?.execution?.placementStatus ? { placementStatus: primary.execution.placementStatus } : {}),
      ...(primary?.execution?.candidateNodes ? { candidateNodes: primary.execution.candidateNodes } : {}),
      ...(primary?.execution?.queuePriority ? { queuePriority: primary.execution.queuePriority } : {}),
      planProgress: primary?.currentPlan ? { completed: primary.currentPlan.completedCount, total: primary.currentPlan.totalCount, currentStepTitle: primary.currentPlan.currentStepTitle, stalled: Boolean(primary.currentPlan.stalled) } : null,
      workersCount: workerCards.length,
      activeWorkerCount: workerCards.filter(w => w.status === 'running' || w.executionStatus === 'running').length,
      idleActiveWorkerCount: typeof biz.idleActiveWorkerCount === 'number'
        ? biz.idleActiveWorkerCount
        : workerCards.filter(w => w.lifecycle?.kind !== 'completed' && w.status !== 'running' && w.executionStatus !== 'running').length,
      waitingCategory: biz.waitingCategory || null,
      waitingSummary: String(biz.waitingSummary || '').trim() || null,
      unsatisfiedDependencyCount: activeDepTitles.length,
      activeDependencyTitles: activeDepTitles,
      watches: (biz.watches || []).map(summarizeWatchForUi).filter(Boolean),
      openDecisionCount: openDecs.length,
      updatedAt: biz.updatedAt || 0,
      inlineAction,
    });
  }

  const standaloneList = Array.isArray(snap?.unassociatedWorkers)
    ? snap.unassociatedWorkers
    : [...taskById.values()].filter(t => t.role !== 'coordinator' && !assignedWorkers.has(t.id));
  for (const w of standaloneList) {
    const sup = fallbackActorSupervisory(w);
    let inlineAction = null;
    if (sup.status === 'needs_decision' && w.pendingRequests?.[0]) {
      const r = w.pendingRequests[0];
      inlineAction = r.kind === 'question'
        ? { kind: 'native_question', actorId: w.id, actorTitle: w.title, requestId: r.id, prompt: r.prompt, threadId: r.threadId, turnId: r.turnId, connectionEpoch: r.connectionEpoch, observedAt: w.updatedAt || Date.now() }
        : { kind: 'native_approval', actorId: w.id, actorTitle: w.title, requestId: r.id, requestKind: r.kind, prompt: r.prompt, threadId: r.threadId, turnId: r.turnId, connectionEpoch: r.connectionEpoch, expiresAt: null, channelMode: 'workbench', chatId: null, observedAt: w.updatedAt || Date.now() };
    } else if (sup.status === 'blocked') {
      inlineAction = { kind: 'incident', subKind: sup.subStatus || 'failed', actorId: w.id, actorTitle: w.title, coordinatorTaskId: null, projectId: w.projectId || null, businessTaskId: null, status: w.status, executionStatus: w.executionStatus, barrierCount: w.uncertainBarrierCount || 0, recoveryAttempts: w.recovery?.attempts || 0, detail: sup.detail || '', stuckTool: w.watchdog?.stuckTool || null, currentStepTitle: w.currentPlan?.currentStepTitle || null, sinceAt: sup.agingSinceAt || w.updatedAt || Date.now() };
    }
    items.push({
      id: 'worker:' + w.id,
      kind: 'standalone_worker',
      projectId: w.projectId || null,
      projectName: w.projectId ? (projectById.get(w.projectId)?.name || '') : '',
      businessTaskId: null,
      actorId: w.id,
      coordinatorTaskId: null,
      title: w.title || w.id,
      sourceLabel: w.sourceLabel || '派单',
      sourceUrl: w.sourceUrl || null,
      version: null,
      supervisory: sup,
      decisionSummary: w.decisionSummary || { text: sup.detail || w.waitingReason || '独立执行者', sourceKind: 'fallback', sourceLabel: '状态摘要', updatedAt: w.updatedAt || null },
      node: w.execution ? w.execution.node : (w.threadNode || null),
      backend: w.execution?.backend || w.threadBackend || null,
      model: w.execution?.model || null,
      ...(w.execution?.placementStatus ? { placementStatus: w.execution.placementStatus } : {}),
      ...(w.execution?.candidateNodes ? { candidateNodes: w.execution.candidateNodes } : {}),
      ...(w.execution?.queuePriority ? { queuePriority: w.execution.queuePriority } : {}),
      planProgress: w.currentPlan ? { completed: w.currentPlan.completedCount, total: w.currentPlan.totalCount, currentStepTitle: w.currentPlan.currentStepTitle, stalled: Boolean(w.currentPlan.stalled) } : null,
      workersCount: 1,
      activeWorkerCount: sup.status === 'in_progress' ? 1 : 0,
      watches: [],
      openDecisionCount: 0,
      updatedAt: w.updatedAt || 0,
      inlineAction,
    });
  }

  for (const d of snap?.decisions || []) {
    if (d.status !== 'open' || d.businessTaskId) continue;
    const sup = { status: 'needs_decision', subStatus: 'decision', subLabel: '项目待拍板', rank: 5, tone: 'warn', requiresTriage: true, agingSinceAt: d.createdAt, detail: d.title };
    items.push({
      id: 'coord:decision:' + d.id,
      kind: 'coordinator_item',
      projectId: d.projectId,
      projectName: projectById.get(d.projectId)?.name || '',
      businessTaskId: null,
      actorId: d.coordinatorTaskId,
      coordinatorTaskId: d.coordinatorTaskId,
      title: d.title,
      sourceLabel: '项目协调者',
      sourceUrl: null,
      version: null,
      supervisory: sup,
      decisionSummary: { text: d.summary || d.title, sourceKind: 'decision', sourceLabel: '未决待拍板', updatedAt: d.createdAt },
      node: null,
      backend: null,
      model: null,
      planProgress: null,
      workersCount: 0,
      activeWorkerCount: 0,
      watches: [],
      openDecisionCount: 1,
      updatedAt: d.updatedAt || d.createdAt,
      inlineAction: { kind: 'decision', decisionId: d.id, projectId: d.projectId, businessTaskId: null, coordinatorTaskId: d.coordinatorTaskId, title: d.title, summary: d.summary || '', options: d.options || [], createdAt: d.createdAt, feishuBound: true },
    });
  }

  for (const item of items) {
    if (counts[item.supervisory.status] !== undefined) counts[item.supervisory.status]++;
  }
  items.sort((a, b) => (b.supervisory.rank - a.supervisory.rank) || ((b.updatedAt || 0) - (a.updatedAt || 0)));

  const coordinators = (snap?.projects || []).map(p => {
    const c = taskById.get(p.coordinatorTaskId);
    const sup = fallbackActorSupervisory(c);
    return {
      projectId: p.id,
      projectName: p.name,
      coordinatorTaskId: p.coordinatorTaskId,
      title: c?.title || p.name + ' 协调者',
      chatId: c?.chatId || null,
      feishuBound: Boolean(c?.chatId),
      sessionGeneration: 1,
      sessionTurnCount: 0,
      supervisory: sup,
      decisionSummary: c?.decisionSummary || { text: sup.detail || sup.subLabel, sourceKind: 'fallback', sourceLabel: '协调者状态', updatedAt: c?.updatedAt || null },
      openDecisionCount: (c?.openDecisions || []).length,
      pendingApprovalCount: (c?.pendingRequests || []).length,
      updatedAt: c?.updatedAt || 0,
    };
  });

  return { counts, items, coordinators, workerSlots: { nodes: [], sharedQueue: [] }, recentReceipts: [] };
}

function rebuildIndexes() {
  const taskById = new Map();
  const projectById = new Map();
  const businessById = new Map();
  if (snapshot) {
    for (const t of snapshot.tasks || []) taskById.set(t.id, t);
    for (const p of snapshot.projects || []) {
      projectById.set(p.id, p);
      for (const t of p.tasks || []) if (!taskById.has(t.id)) taskById.set(t.id, t);
    }
    for (const b of snapshot.businessTasks || []) businessById.set(b.id, b);
  }
  supView = snapshot?.supervisory ? snapshot.supervisory : buildFallbackSupervisory(snapshot);
  const itemById = new Map();
  for (const item of supView.items || []) itemById.set(item.id, item);
  snapshotIndex = { taskById, projectById, businessById, itemById };

  // Reconcile optimistic local receipts against persisted server receipts
  const serverIds = new Set((supView.recentReceipts || []).map(r => r.id));
  for (let i = localReceipts.length - 1; i >= 0; i--) {
    const rec = localReceipts[i];
    if (serverIds.has(rec.id) || (rec.matchId && serverIds.has(rec.matchId))) {
      localReceipts.splice(i, 1);
    } else if (Date.now() - rec.createdAt > 120_000 && rec.tone !== 'error') {
      localReceipts.splice(i, 1);
    }
  }
}

function projectScopedItems() {
  const all = supView.items || [];
  if (!projectFilter) return all;
  return all.filter(item => item.projectId === projectFilter);
}

function matchesSearch(item, q) {
  if (!q) return true;
  const hay = [
    item.title,
    item.projectName,
    item.sourceLabel,
    item.decisionSummary?.text,
    item.waitingSummary,
    ...(item.activeDependencyTitles || []),
    ...(item.watches || []).flatMap(w => [w.ref, w.shortLabel, w.title, w.stateLabel]),
    item.supervisory?.subLabel,
    item.node,
    item.placementStatus === 'unbound' ? '待分配' : '',
    ...(item.candidateNodes || []),
    item.backend,
    item.businessTaskId,
    item.actorId,
  ].filter(Boolean).join(' ').toLowerCase();
  return hay.includes(q);
}

function isItemTriageable(item) {
  if (!item || !item.supervisory) return false;
  if (item.supervisory.requiresTriage) return true;
  return item.supervisory.status === 'needs_decision';
}

function computeKpiCounts(items) {
  const counts = { needs_decision: 0, blocked: 0, in_progress: 0, queued_waiting: 0, archived: 0 };
  for (const item of items) {
    if (counts[item.supervisory.status] !== undefined) counts[item.supervisory.status]++;
  }
  return counts;
}

function filteredItems() {
  const q = searchQuery.trim().toLowerCase();
  return projectScopedItems().filter(item => {
    if (kindFilter !== 'all' && item.kind !== kindFilter) return false;
    if (onlyPending && !isItemTriageable(item)) return false;
    if (statusFilter && item.supervisory.status !== statusFilter) return false;
    if (q && !matchesSearch(item, q)) return false;
    return true;
  });
}

function actionableItemsList() {
  return projectScopedItems().filter(item => Boolean(item.inlineAction) && isItemTriageable(item));
}

const QUEUE_PRIORITY_LABELS = {
  user_followup: '追问优先',
  high: '高优',
  normal: '普通',
  low: '低优',
};

function isUnboundPlacement(nodeName, meta) {
  if (meta && meta.placementStatus === 'unbound') return true;
  return nodeName === null || nodeName === undefined || String(nodeName).trim() === '';
}

function formatPlacementLabel(execution, threadNode, compact) {
  const resolvedNode = execution
    ? (execution.placementStatus === 'unbound' ? null : (execution.node ?? threadNode ?? null))
    : (threadNode ?? null);
  const unbound = (execution && execution.placementStatus === 'unbound')
    || resolvedNode === null
    || String(resolvedNode).trim() === '';
  if (unbound) {
    const candidates = Array.isArray(execution?.candidateNodes) ? execution.candidateNodes.filter(Boolean) : [];
    if (!compact && candidates.length > 0) {
      return '待分配 (' + candidates.join('/') + ')';
    }
    return '待分配';
  }
  const raw = String(resolvedNode).trim();
  return raw.toLowerCase() === 'local' ? '本机' : raw;
}

function renderNodeBadge(nodeName, backend, meta) {
  if (isUnboundPlacement(nodeName, meta)) {
    const candidates = Array.isArray(meta?.candidateNodes) ? meta.candidateNodes.filter(Boolean) : [];
    const label = !meta?.compact && candidates.length > 0
      ? '待分配 (' + candidates.join('/') + ')'
      : '待分配';
    const el = node('span', 'node-badge node-badge-unbound', label);
    const tipParts = ['节点待分配'];
    if (candidates.length > 0) tipParts.push('候选池：' + candidates.join(' → '));
    if (meta?.queuePriority && QUEUE_PRIORITY_LABELS[meta.queuePriority]) {
      tipParts.push('队列优先级：' + QUEUE_PRIORITY_LABELS[meta.queuePriority]);
    }
    if (backend) tipParts.push('后端：' + backend);
    el.title = tipParts.join(' · ');
    el.dataset.node = 'unbound';
    el.dataset.nodeKind = 'unbound';
    el.dataset.placementStatus = 'unbound';
    return el;
  }
  const raw = String(nodeName).trim();
  const isRemote = raw.toLowerCase() !== 'local';
  const label = isRemote ? raw : '本机';
  const el = node('span', 'node-badge ' + (isRemote ? 'node-badge-remote' : 'node-badge-local'), label);
  el.title = '运行节点：' + (isRemote ? raw + ' (远端主机)' : '本机 (local)') + (backend ? ' · ' + backend : '');
  el.dataset.node = isRemote ? raw : 'local';
  el.dataset.nodeKind = isRemote ? 'remote' : 'local';
  el.dataset.placementStatus = 'bound';
  return el;
}

function unitTagInfo(kind) {
  if (kind === 'standalone_worker') return { label: '独立', cls: 'unit-tag standalone' };
  if (kind === 'coordinator_item') return { label: '协调者', cls: 'unit-tag coordinator' };
  return { label: '业务', cls: 'unit-tag' };
}

function primaryActionMeta(item) {
  const act = item.inlineAction;
  if (!act) return null;
  if (act.kind === 'decision') return { label: '拍板', cls: 'warn' };
  if (act.kind === 'native_approval') return { label: '审批', cls: 'warn' };
  if (act.kind === 'native_question') return { label: '回复', cls: 'warn' };
  if (act.kind === 'incident') return { label: '处置', cls: item.supervisory.tone === 'warn' ? 'warn' : 'err' };
  return null;
}

function renderHealthAndTopbar() {
  const dot = $('connection-dot');
  const connText = $('connection-text');
  const rtText = $('runtime-status');
  const modeBadge = $('mode-badge');

  if (!snapshot) {
    setClass(dot, 'ok', false);
    setClass(dot, 'warn', true);
    setClass(dot, 'err', false);
    if (connText) connText.textContent = '连接中';
    if (rtText) rtText.textContent = '读取运行态';
  } else if (snapshotStale) {
    setClass(dot, 'ok', false);
    setClass(dot, 'warn', false);
    setClass(dot, 'err', true);
    if (connText) connText.textContent = '快照断连重试中';
    if (rtText) rtText.textContent = '数据可能滞后';
  } else {
    const hb = snapshot.runtime;
    const healthy = Boolean(hb && hb.status === 'running' && (currentNow() - hb.lastSeenAt) < 45_000);
    setClass(dot, 'ok', healthy);
    setClass(dot, 'warn', !healthy);
    setClass(dot, 'err', false);
    if (connText) connText.textContent = '在线 · 2s 轮询';
    if (rtText) {
      rtText.textContent = hb
        ? (healthy ? '控制面正常 (PID ' + hb.pid + ')' : '心跳陈旧 · ' + formatRelativeTime(hb.lastSeenAt))
        : '控制面未启动';
    }
  }

  if (modeBadge) {
    const interactive = isInteractive();
    modeBadge.textContent = interactive ? '交互控制' : '只读模式';
    setClass(modeBadge, 'interactive', interactive);
    setClass(modeBadge, 'readonly', !interactive);
  }

  // Project filter dropdown
  const select = $('project-filter');
  if (select && snapshot) {
    const projects = snapshot.projects || [];
    const desiredValues = ['', ...projects.map(p => p.id)];
    const currentValues = [...(select.childNodes || [])].map(opt => opt.value);
    const same = desiredValues.length === currentValues.length && desiredValues.every((v, i) => v === currentValues[i]);
    if (!same) {
      const frag = document.createDocumentFragment();
      const allOpt = node('option', '', '全部项目 (' + projects.length + ')');
      allOpt.value = '';
      frag.append(allOpt);
      for (const p of projects) {
        const opt = node('option', '', p.name);
        opt.value = p.id;
        frag.append(opt);
      }
      select.replaceChildren(frag);
    }
    if (projectFilter && !projects.some(p => p.id === projectFilter)) {
      projectFilter = '';
    }
    select.value = projectFilter;
  }

  // Rapid clear button
  const rapidBtn = $('rapid-clear-btn');
  if (rapidBtn) {
    const pendingList = actionableItemsList();
    if (!snapshot) {
      rapidBtn.hidden = true;
    } else if (pendingList.length === 0) {
      rapidBtn.hidden = false;
      rapidBtn.textContent = '✓ 待办已清空';
      setClass(rapidBtn, 'triage-go', false);
      setClass(rapidBtn, 'triage-done', true);
      rapidBtn.disabled = true;
    } else {
      rapidBtn.hidden = false;
      rapidBtn.textContent = rapidClearMode
        ? '⚡ 连续清空中 (余 ' + pendingList.length + ')'
        : '⚡ 连续清空待办 (' + pendingList.length + ')';
      setClass(rapidBtn, 'triage-go', true);
      setClass(rapidBtn, 'triage-done', false);
      rapidBtn.disabled = false;
    }
  }

  // Dispatch button disabled state in read-only mode
  const dispatchBtn = $('open-dispatch-btn');
  if (dispatchBtn) {
    const canWrite = isInteractive() && (snapshot?.projects || []).length > 0;
    dispatchBtn.disabled = !canWrite;
    dispatchBtn.title = canWrite ? '下达新任务或向协调者发指令' : '当前为只读模式或无可用项目';
  }

  const scopedProjects = projectFilter
    ? (snapshot?.projects || []).filter(p => p.id === projectFilter)
    : (snapshot?.projects || []);
  const triageTotal = scopedProjects.reduce((sum, p) => sum + (Number(p.triageIssueCount) || 0), 0);
  const activeRulesTotal = scopedProjects.reduce((sum, p) => sum + (Number(p.activeRuleCount) || 0), 0);
  const activeNotesTotal = scopedProjects.reduce((sum, p) => sum + (Number(p.activeNoteCount) || 0), 0);

  const triageBtn = $('open-triage-btn');
  if (triageBtn) {
    triageBtn.disabled = (snapshot?.projects || []).length === 0;
    triageBtn.textContent = snapshot ? '待分诊 (' + triageTotal + ')' : '待分诊';
    setClass(triageBtn, 'has-alert', triageTotal > 0);
    triageBtn.title = triageTotal > 0
      ? ('当前有 ' + triageTotal + ' 条符合仓库规则但尚未建档的开放 Issue')
      : '当前没有未分诊的符合条件开放 Issue';
  }

  const rulesBtn = $('open-rules-btn');
  if (rulesBtn) {
    rulesBtn.disabled = (snapshot?.projects || []).length === 0;
    rulesBtn.textContent = snapshot ? '规则与备忘 (' + activeRulesTotal + ')' : '规则与备忘';
    rulesBtn.title = '生效热规则 ' + activeRulesTotal + ' 条 · 参考备忘 ' + activeNotesTotal + ' 条（点击热管理）';
  }

  // Notice bar
  const noticeBar = $('notice-bar');
  const noticeTextEl = $('notice-text');
  const noticeRightEl = $('notice-right');
  if (noticeBar) {
    const show = Boolean(noticeMessage);
    noticeBar.hidden = !show;
    setClass(noticeBar, 'error', noticeIsError);
    if (noticeTextEl) noticeTextEl.textContent = noticeMessage;
    if (noticeRightEl) noticeRightEl.textContent = noticeRight;
  }
}

function renderKpiStrip() {
  const host = $('kpi-strip');
  if (!host) return;
  const scoped = projectScopedItems();
  const counts = computeKpiCounts(scoped);
  const frag = document.createDocumentFragment();
  for (const key of STATUS_ORDER) {
    const meta = STATUS_META[key];
    const count = counts[key] || 0;
    const btn = node('button', 'kpi-card tone-' + meta.tone);
    btn.type = 'button';
    btn.dataset.status = key;
    if (statusFilter === key) setClass(btn, 'active', true);
    if (count === 0) setClass(btn, 'zero', true);
    btn.title = meta.hint + '（点击筛选）';
    btn.append(node('span', 'kpi-label', meta.short));
    btn.append(node('span', 'kpi-num tnum', String(count)));
    btn.addEventListener('click', () => {
      statusFilter = statusFilter === key ? '' : key;
      if (statusFilter === 'archived') archivedOpen = true;
      onlyPending = false;
      renderAll();
    });
    frag.append(btn);
  }
  host.replaceChildren(frag);
}

function renderToolbarControls() {
  const clearBtn = $('clear-filter-btn');
  const parts = [];
  if (statusFilter) parts.push('状态:' + (STATUS_META[statusFilter]?.short || statusFilter));
  if (kindFilter !== 'all') parts.push(kindFilter === 'business_task' ? '仅业务任务' : kindFilter === 'standalone_worker' ? '仅独立执行者' : '仅协调者待办');
  if (onlyPending) parts.push('仅看待我处理');
  if (searchQuery.trim()) parts.push('关键词');
  if (clearBtn) {
    clearBtn.hidden = parts.length === 0;
    clearBtn.textContent = parts.length ? '清除筛选 (' + parts.join(' · ') + ') ✕' : '';
  }

  const onlyBtn = $('only-pending-btn');
  if (onlyBtn) {
    setClass(onlyBtn, 'active', onlyPending);
    if (typeof onlyBtn.setAttribute === 'function') onlyBtn.setAttribute('aria-pressed', String(onlyPending));
  }

  const listBtn = $('view-list-btn');
  const boardBtn = $('view-board-btn');
  if (listBtn) {
    setClass(listBtn, 'active', viewMode === 'list');
    if (typeof listBtn.setAttribute === 'function') listBtn.setAttribute('aria-selected', String(viewMode === 'list'));
  }
  if (boardBtn) {
    setClass(boardBtn, 'active', viewMode === 'board');
    if (typeof boardBtn.setAttribute === 'function') boardBtn.setAttribute('aria-selected', String(viewMode === 'board'));
  }
}

function mergedReceipts() {
  const out = [];
  const seen = new Set();
  for (const r of localReceipts) {
    if (dismissedReceiptIds.has(r.id) || seen.has(r.id)) continue;
    seen.add(r.id);
    out.push(r);
  }
  for (const r of supView.recentReceipts || []) {
    if (dismissedReceiptIds.has(r.id) || seen.has(r.id)) continue;
    seen.add(r.id);
    out.push(r);
  }
  out.sort((a, b) => (b.updatedAt || b.createdAt) - (a.updatedAt || a.createdAt));
  return out.slice(0, 6);
}

function renderReceiptsStrip() {
  const host = $('receipts-host');
  if (!host) return;
  const list = mergedReceipts();
  if (list.length === 0) {
    host.hidden = true;
    host.replaceChildren();
    return;
  }
  host.hidden = false;
  const frag = document.createDocumentFragment();
  for (const r of list) {
    const row = node('div', 'receipt-row ' + (r.tone || 'pending'));
    const left = node('div', 'receipt-left');
    const pillCls = r.tone === 'confirmed' ? 'pill ok' : r.tone === 'error' ? 'pill err' : 'pill info';
    left.append(node('span', pillCls, r.stageLabel));
    left.append(node('span', 'receipt-title', r.title));
    if (r.mirrorLabel) {
      const mCls = r.mirrorStatus === 'sent' ? 'pill ok' : r.mirrorStatus === 'uncertain' ? 'pill err' : 'pill calm';
      left.append(node('span', mCls, r.mirrorLabel));
    }
    if (r.error || r.mirrorError) {
      left.append(node('span', 'receipt-err', r.error || r.mirrorError));
    }
    const right = node('div', 'receipt-right');
    right.append(node('span', 'muted-note tnum', formatClock(r.updatedAt || r.createdAt)));
    if (r.tone === 'error' && r.actorId) {
      const l3Btn = node('button', 'act-btn err', 'L3 排障');
      l3Btn.type = 'button';
      l3Btn.addEventListener('click', () => openActorDrawer(r.actorId, 'diagnostics'));
      right.append(l3Btn);
    }
    const closeBtn = node('button', 'icon-btn', '✕');
    closeBtn.type = 'button';
    closeBtn.title = '收起此回执';
    closeBtn.addEventListener('click', () => {
      dismissedReceiptIds.add(r.id);
      renderReceiptsStrip();
    });
    right.append(closeBtn);
    row.append(left, right);
    frag.append(row);
  }
  host.replaceChildren(frag);
}

function renderCalmStrip() {
  const host = $('calm-host');
  if (!host) return;
  const scoped = projectScopedItems();
  const pendingCount = actionableItemsList().length;
  const activeCount = scoped.filter(item => item.supervisory.status !== 'archived').length;
  if (!snapshot || pendingCount > 0 || activeCount === 0) {
    host.hidden = true;
    host.replaceChildren();
    return;
  }
  host.hidden = false;
  const strip = node('div', 'calm-strip');
  strip.append(node('span', 'calm-check', '✓'));
  strip.append(node('span', '', '当前所有待拍板、原生审批与异常阻塞项均已清零，' + activeCount + ' 个活跃工作单元正安静自主推进。'));
  host.replaceChildren(strip);
}

function pushLocalReceipt(entry) {
  localReceipts.unshift({
    id: entry.id,
    matchId: entry.matchId || null,
    kind: entry.kind,
    actorId: entry.actorId || '',
    title: entry.title,
    stageStatus: entry.stageStatus || 'pending',
    stageLabel: entry.stageLabel || '提交中…',
    tone: entry.tone || 'pending',
    error: entry.error || null,
    mirrorStatus: entry.mirrorStatus || null,
    mirrorLabel: entry.mirrorLabel || null,
    mirrorError: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
  if (localReceipts.length > 12) localReceipts.length = 12;
  renderReceiptsStrip();
}

function updateLocalReceipt(id, patch) {
  const found = localReceipts.find(r => r.id === id);
  if (!found) return;
  Object.assign(found, patch, { updatedAt: Date.now() });
  renderReceiptsStrip();
}

async function postJson(url, body, idempotencyKey) {
  const headers = { 'content-type': 'application/json' };
  if (idempotencyKey) headers['idempotency-key'] = idempotencyKey;
  const response = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  let payload = {};
  try {
    payload = await response.json();
  } catch {}
  return { ok: response.ok, status: response.status, payload };
}

function advanceAfterInlineCompletion(completedItemId) {
  if (rapidClearMode) {
    const remaining = actionableItemsList().filter(item => item.id !== completedItemId);
    if (remaining.length > 0) {
      expandedItemId = remaining[0].id;
      showToast('已处理，自动展开下一项待办（余 ' + remaining.length + ' 项）');
    } else {
      expandedItemId = null;
      rapidClearMode = false;
      showToast('全部待办已清空！');
    }
  } else if (expandedItemId === completedItemId) {
    expandedItemId = null;
  }
}

function getDecisionDraft(action) {
  let draft = decisionDrafts.get(action.decisionId);
  if (!draft) {
    const recOpt = (action.options || []).find(o => o.recommended) || (action.options || [])[0] || null;
    draft = {
      selectedOptionId: recOpt ? recOpt.id : '',
      customMode: false,
      note: '',
      mirrorToFeishu: Boolean(action.feishuBound),
      feedback: '',
      feedbackTone: '',
    };
    decisionDrafts.set(action.decisionId, draft);
  }
  return draft;
}

function latestCompletedWorkerSummary(workers) {
  let best = null;
  for (const w of workers || []) {
    if (w?.completion?.kind !== 'completed') continue;
    const text = String(w.completion.summary || '').trim();
    if (!text) continue;
    const at = Number(w.completion.at || w.updatedAt || 0);
    if (!best || at > best.at) best = { text, at };
  }
  return best ? best.text : '';
}

function getManualArchiveDraft(biz, workers, feishuBound) {
  let draft = manualArchiveDrafts.get(biz.id);
  if (!draft) {
    const latest = latestCompletedWorkerSummary(workers);
    const existingSummary = String(biz.summary || '').trim();
    draft = {
      outcome: 'delivered',
      summary: existingSummary ? existingSummary.slice(0, 200) : (latest ? latest.slice(0, 200) : '手动确认交付归档'),
      autoFinishWorkers: false,
      dismissOpenDecisionsReason: '',
      reopenSummary: '',
      mirrorToFeishu: Boolean(feishuBound),
      feedback: '',
      feedbackTone: '',
    };
    manualArchiveDrafts.set(biz.id, draft);
  }
  return draft;
}

function getQuestionDraft(action) {
  const key = action.actorId + ':' + action.requestId;
  let draft = questionDrafts.get(key);
  if (!draft) {
    draft = { text: '', feedback: '', feedbackTone: '' };
    questionDrafts.set(key, draft);
  }
  return draft;
}

function getIncidentDraft(action) {
  let draft = incidentDrafts.get(action.actorId);
  if (!draft) {
    draft = { note: '', feedback: '', feedbackTone: '' };
    incidentDrafts.set(action.actorId, draft);
  }
  return draft;
}

async function submitDecisionResponse(item, action, outcome) {
  const actionKey = 'decision:' + action.decisionId;
  if (inFlightActions.has(actionKey)) return;
  const draft = getDecisionDraft(action);
  const trimmedNote = (draft.note || '').trim();
  if (outcome === 'resolved' && draft.customMode && !trimmedNote) {
    draft.feedback = '选择自定义批示时请填写具体意见或指令。';
    draft.feedbackTone = 'err';
    renderAll();
    return;
  }
  if (outcome === 'resolved' && !draft.customMode && !draft.selectedOptionId && !trimmedNote) {
    draft.feedback = '请先选择一个决策方案或填写备注。';
    draft.feedbackTone = 'err';
    renderAll();
    return;
  }
  if (outcome === 'dismissed' && !trimmedNote) {
    draft.note = '负责人从工作台忽略关闭';
  }
  inFlightActions.add(actionKey);
  draft.feedback = '';
  const idem = makeIdempotencyKey('dec');
  const receiptId = 'local-dec-' + idem;
  pushLocalReceipt({
    id: receiptId,
    matchId: 'dashboard:decision:' + idem,
    kind: 'decision',
    actorId: action.coordinatorTaskId,
    title: (outcome === 'dismissed' ? '忽略待拍板' : '拍板') + ' · ' + action.title,
    stageLabel: '正在提交拍板…',
    tone: 'pending',
  });
  renderAll();
  try {
    const body = {
      outcome,
      ...(outcome === 'resolved' && !draft.customMode && draft.selectedOptionId ? { selectedOptionId: draft.selectedOptionId } : {}),
      ...(draft.note.trim() ? { note: draft.note.trim() } : {}),
      idempotencyKey: idem,
      mirrorToFeishu: Boolean(draft.mirrorToFeishu),
      interruptCurrentTurn: false,
    };
    const res = await postJson(
      '/api/projects/' + encodeURIComponent(action.projectId) + '/decisions/' + encodeURIComponent(action.decisionId) + '/respond',
      body,
      idem,
    );
    if (res.ok) {
      decisionDrafts.delete(action.decisionId);
      updateLocalReceipt(receiptId, {
        stageStatus: res.payload.status || 'pending',
        stageLabel: res.payload.status === 'delivered' ? '已投递协调者' : '已闭环 · 排队通知协调者',
        tone: 'confirmed',
        mirrorStatus: res.payload.mirrored ? 'pending' : null,
        mirrorLabel: res.payload.mirrored ? '同步飞书群中' : null,
      });
      showToast(outcome === 'dismissed' ? '已忽略并关闭该待拍板' : '拍板已确认并通知协调者');
      advanceAfterInlineCompletion(item.id);
      await refreshSnapshot(true);
      if (drawerTarget) void reloadDrawerDetail();
    } else if (res.status === 409) {
      const closed = res.payload.decision || null;
      externalClosedDecisions.set(action.decisionId, {
        message: res.payload.error || '该待拍板已由其他端关闭',
        decision: closed,
      });
      updateLocalReceipt(receiptId, {
        stageLabel: '外部已闭环（状态已收敛）',
        tone: 'confirmed',
        error: res.payload.error || null,
      });
      showToast('该待拍板已在飞书或其他端关闭，已自动同步最新状态');
      await refreshSnapshot(true);
      if (drawerTarget) void reloadDrawerDetail();
    } else {
      draft.feedback = res.payload.error || ('提交失败 (HTTP ' + res.status + ')');
      draft.feedbackTone = 'err';
      updateLocalReceipt(receiptId, {
        stageLabel: '拍板提交失败',
        tone: 'error',
        error: draft.feedback,
      });
    }
  } catch (err) {
    draft.feedback = '网络异常：' + String(err?.message || err);
    draft.feedbackTone = 'err';
    updateLocalReceipt(receiptId, { stageLabel: '网络异常', tone: 'error', error: draft.feedback });
  } finally {
    inFlightActions.delete(actionKey);
    renderAll();
  }
}

async function submitApprovalDecision(item, action, decision) {
  const actionKey = 'approval:' + action.actorId + ':' + action.requestId;
  if (inFlightActions.has(actionKey)) return;
  inFlightActions.add(actionKey);
  const idem = makeIdempotencyKey('appr');
  const receiptId = 'local-appr-' + idem;
  const label = decision === 'approve' ? '允许执行' : '拒绝执行';
  pushLocalReceipt({
    id: receiptId,
    matchId: 'approval:' + action.actorId + ':' + action.connectionEpoch + ':' + action.requestId,
    kind: 'approval',
    actorId: action.actorId,
    title: '原生审批（' + label + '）· ' + action.actorTitle,
    stageLabel: '正在提交审批…',
    tone: 'pending',
  });
  renderAll();
  try {
    const res = await postJson(
      '/api/tasks/' + encodeURIComponent(action.actorId) + '/approvals',
      {
        requestId: action.requestId,
        threadId: action.threadId,
        turnId: action.turnId,
        epoch: action.connectionEpoch,
        decision,
        idempotencyKey: idem,
      },
      idem,
    );
    if (res.ok) {
      updateLocalReceipt(receiptId, {
        matchId: res.payload.approvalActionId || null,
        stageStatus: res.payload.status || 'pending',
        stageLabel: res.payload.status === 'confirmed' ? '审批已生效' : '已受理 · 等待内核确认',
        tone: res.payload.status === 'confirmed' ? 'confirmed' : 'pending',
      });
      showToast('已提交「' + label + '」，等待内核回执');
      advanceAfterInlineCompletion(item.id);
      await refreshSnapshot(true);
      if (drawerTarget) void reloadDrawerDetail();
    } else if (res.status === 409) {
      updateLocalReceipt(receiptId, {
        stageLabel: '审批已由其他端处理',
        tone: 'confirmed',
        error: res.payload.error || null,
      });
      showToast(res.payload.error || '审批已被处理，正在同步最新状态');
      await refreshSnapshot(true);
      if (drawerTarget) void reloadDrawerDetail();
    } else {
      const msg = res.payload.error || ('审批失败 (HTTP ' + res.status + ')');
      updateLocalReceipt(receiptId, { stageLabel: '审批提交失败', tone: 'error', error: msg });
      showToast(msg);
    }
  } catch (err) {
    const msg = '网络异常：' + String(err?.message || err);
    updateLocalReceipt(receiptId, { stageLabel: '网络异常', tone: 'error', error: msg });
    showToast(msg);
  } finally {
    inFlightActions.delete(actionKey);
    renderAll();
  }
}

async function submitQuestionReply(item, action) {
  const key = action.actorId + ':' + action.requestId;
  const actionKey = 'question:' + key;
  if (inFlightActions.has(actionKey)) return;
  const draft = getQuestionDraft(action);
  const text = (draft.text || '').trim();
  if (!text) {
    draft.feedback = '请输入回复内容后再提交。';
    draft.feedbackTone = 'err';
    renderAll();
    return;
  }
  inFlightActions.add(actionKey);
  draft.feedback = '';
  const idem = makeIdempotencyKey('qreply');
  const receiptId = 'local-msg-' + idem;
  pushLocalReceipt({
    id: receiptId,
    matchId: 'dashboard:' + idem,
    kind: 'message',
    actorId: action.actorId,
    title: '回复提问 · ' + action.actorTitle,
    stageLabel: '正在投递回复…',
    tone: 'pending',
  });
  renderAll();
  try {
    const res = await postJson(
      '/api/tasks/' + encodeURIComponent(action.actorId) + '/messages',
      { text, idempotencyKey: idem, mirrorToFeishu: false, interruptCurrentTurn: false },
      idem,
    );
    if (res.ok) {
      questionDrafts.delete(key);
      updateLocalReceipt(receiptId, {
        stageLabel: res.payload.status === 'delivered' ? '回复已投递执行者' : '已入队等待投递',
        tone: 'confirmed',
      });
      showToast('已回复执行者');
      advanceAfterInlineCompletion(item.id);
      await refreshSnapshot(true);
      if (drawerTarget) void reloadDrawerDetail();
    } else {
      draft.feedback = res.payload.error || ('发送失败 (HTTP ' + res.status + ')');
      draft.feedbackTone = 'err';
      updateLocalReceipt(receiptId, { stageLabel: '回复失败', tone: 'error', error: draft.feedback });
    }
  } catch (err) {
    draft.feedback = '网络异常：' + String(err?.message || err);
    draft.feedbackTone = 'err';
    updateLocalReceipt(receiptId, { stageLabel: '网络异常', tone: 'error', error: draft.feedback });
  } finally {
    inFlightActions.delete(actionKey);
    renderAll();
  }
}

async function submitControlAction(item, actorId, actionName, reason) {
  const actionKey = 'ctrl:' + actorId + ':' + actionName;
  if (inFlightActions.has(actionKey)) return;
  inFlightActions.add(actionKey);
  const idem = makeIdempotencyKey('ctrl');
  const labels = {
    release_uncertain: '释放投递屏障',
    resume: '恢复执行',
    pause: '暂停执行',
    interrupt: '中断当前卡顿回合',
  };
  const label = labels[actionName] || actionName;
  const receiptId = 'local-ctrl-' + idem;
  pushLocalReceipt({
    id: receiptId,
    kind: 'message',
    actorId,
    title: label + ' · ' + (item?.title || actorId),
    stageLabel: '正在执行控制动作…',
    tone: 'pending',
  });
  renderAll();
  try {
    const res = await postJson(
      '/api/tasks/' + encodeURIComponent(actorId) + '/control',
      { action: actionName, ...(reason ? { reason } : {}), idempotencyKey: idem },
      idem,
    );
    if (res.ok) {
      updateLocalReceipt(receiptId, {
        stageLabel: label + '已生效',
        tone: 'confirmed',
      });
      showToast('已执行：' + label);
      if (item && actionName !== 'pause') advanceAfterInlineCompletion(item.id);
      await refreshSnapshot(true);
      if (drawerTarget) void reloadDrawerDetail();
    } else {
      const msg = res.payload.error || (label + '失败 (HTTP ' + res.status + ')');
      updateLocalReceipt(receiptId, { stageLabel: label + '失败', tone: 'error', error: msg });
      showToast(msg);
    }
  } catch (err) {
    const msg = '网络异常：' + String(err?.message || err);
    updateLocalReceipt(receiptId, { stageLabel: '网络异常', tone: 'error', error: msg });
    showToast(msg);
  } finally {
    inFlightActions.delete(actionKey);
    renderAll();
  }
}

async function submitIncidentHandoff(item, action) {
  if (!action.projectId) return;
  const actionKey = 'handoff:' + action.actorId;
  if (inFlightActions.has(actionKey)) return;
  const draft = getIncidentDraft(action);
  const extra = (draft.note || '').trim();
  const text = '请接管处理执行者「' + action.actorTitle + '」的异常阻塞：' + action.detail + (extra ? '\n补充指令：' + extra : '');
  inFlightActions.add(actionKey);
  const idem = makeIdempotencyKey('handoff');
  const receiptId = 'local-handoff-' + idem;
  pushLocalReceipt({
    id: receiptId,
    matchId: 'dashboard:' + idem,
    kind: 'message',
    actorId: action.coordinatorTaskId || '',
    title: '交由协调者接管 · ' + item.title,
    stageLabel: '正在通知协调者…',
    tone: 'pending',
  });
  renderAll();
  try {
    const res = await postJson(
      '/api/projects/' + encodeURIComponent(action.projectId) + '/messages',
      {
        text,
        ...(action.businessTaskId ? { businessTaskId: action.businessTaskId } : {}),
        idempotencyKey: idem,
        mirrorToFeishu: true,
        interruptCurrentTurn: false,
      },
      idem,
    );
    if (res.ok) {
      draft.note = '';
      updateLocalReceipt(receiptId, { stageLabel: '已通知协调者接管', tone: 'confirmed' });
      showToast('已通知项目协调者介入处理');
      await refreshSnapshot(true);
    } else {
      const msg = res.payload.error || ('通知失败 (HTTP ' + res.status + ')');
      draft.feedback = msg;
      draft.feedbackTone = 'err';
      updateLocalReceipt(receiptId, { stageLabel: '通知失败', tone: 'error', error: msg });
    }
  } catch (err) {
    draft.feedback = '网络异常：' + String(err?.message || err);
    draft.feedbackTone = 'err';
    updateLocalReceipt(receiptId, { stageLabel: '网络异常', tone: 'error', error: draft.feedback });
  } finally {
    inFlightActions.delete(actionKey);
    renderAll();
  }
}

async function submitManualBusinessLifecycle(biz, actionKind, feishuBound) {
  const actionKey = 'lifecycle:' + biz.id;
  if (inFlightActions.has(actionKey)) return;
  const workers = drawerTarget?.kind === 'business' && drawerDetail?.businessTask?.id === biz.id
    ? (drawerDetail.workers || [])
    : [];
  const draft = getManualArchiveDraft(biz, workers, feishuBound);
  const isReopen = actionKind === 'reopen';
  const outcome = draft.outcome || 'delivered';
  const outcomeLabel = closureOutcomeLabelText(outcome);
  const summary = isReopen
    ? ((draft.reopenSummary || '').trim() || '工作台手动重新打开')
    : (draft.summary || '').trim();
  if (!isReopen && !summary) {
    draft.feedback = '请填写结单说明后再提交。';
    draft.feedbackTone = 'err';
    renderAll();
    return;
  }
  inFlightActions.add(actionKey);
  draft.feedback = '';
  const idem = makeIdempotencyKey('life');
  const receiptId = 'local-life-' + idem;
  const verb = isReopen ? '重新打开' : ('结单（' + outcomeLabel + '）');
  pushLocalReceipt({
    id: receiptId,
    matchId: 'dashboard-lifecycle:' + idem,
    kind: 'lifecycle',
    actorId: biz.owner?.taskId || '',
    title: verb + ' · ' + biz.title,
    stageLabel: '正在更新业务账本…',
    tone: 'pending',
  });
  renderAll();
  try {
    const dismissReason = (draft.dismissOpenDecisionsReason || '').trim();
    const lifecycle = isReopen
      ? { kind: 'reopen', status: 'open', summary }
      : {
        kind: 'close',
        outcome,
        summary,
        autoFinishWorkers: Boolean(draft.autoFinishWorkers),
        ...(dismissReason ? { dismissOpenDecisionsReason: dismissReason } : {}),
      };
    const res = await postJson(
      '/api/business-tasks/' + encodeURIComponent(biz.id) + '/lifecycle',
      {
        expectedVersion: biz.version || 1,
        lifecycle,
        requestId: idem,
        mirrorToFeishu: Boolean(feishuBound && draft.mirrorToFeishu),
      },
      idem,
    );
    if (res.ok) {
      manualArchiveDrafts.delete(biz.id);
      openDetailKeys.delete('manual-archive:' + biz.id);
      openDetailKeys.delete('manual-reopen:' + biz.id);
      updateLocalReceipt(receiptId, {
        stageLabel: verb + '完成',
        tone: 'confirmed',
        mirrorStatus: res.payload.mirrored ? 'pending' : null,
        mirrorLabel: res.payload.mirrored ? '同步飞书群中' : null,
      });
      showToast('已' + verb + '：' + biz.title);
      await refreshSnapshot(true);
      if (drawerTarget) void reloadDrawerDetail();
    } else if (res.status === 409) {
      draft.feedback = res.payload.error || '业务任务版本或状态存在冲突，已刷新最新状态。';
      draft.feedbackTone = 'err';
      updateLocalReceipt(receiptId, { stageLabel: verb + '受阻', tone: 'error', error: draft.feedback });
      await refreshSnapshot(true);
      if (drawerTarget) void reloadDrawerDetail();
    } else {
      draft.feedback = res.payload.error || (verb + '失败 (HTTP ' + res.status + ')');
      draft.feedbackTone = 'err';
      updateLocalReceipt(receiptId, { stageLabel: verb + '失败', tone: 'error', error: draft.feedback });
    }
  } catch (err) {
    draft.feedback = '网络异常：' + String(err?.message || err);
    draft.feedbackTone = 'err';
    updateLocalReceipt(receiptId, { stageLabel: '网络异常', tone: 'error', error: draft.feedback });
  } finally {
    inFlightActions.delete(actionKey);
    renderAll();
  }
}

function buildInlineActionPanel(item, inDrawer) {
  const action = item.inlineAction;
  if (!action) return null;
  const canWrite = isInteractive();
  const panel = node('div', 'inline-panel' + (inDrawer ? ' in-drawer' : ''));
  panel.dataset.inlineItemId = item.id;
  if (action.kind === 'incident') setClass(panel, 'kind-incident', true);

  if (action.kind === 'decision') {
    const extClosed = externalClosedDecisions.get(action.decisionId);
    if (extClosed) {
      setClass(panel, 'external-closed', true);
      const col = node('div', 'ip-col');
      col.append(node('span', 'pill info', '已在外部端闭环 · 自动收敛'));
      col.append(node('h4', 'ip-title', action.title));
      const res = extClosed.decision?.resolution;
      const detailText = res?.kind === 'resolved'
        ? '最终方案：' + (res.selectedOptionLabel || res.selectedOptionId || '自定义') + (res.note ? ' · 备注：' + res.note : '')
        : extClosed.message;
      col.append(node('div', 'ip-body', detailText));
      const btnRow = node('div', 'btn-row');
      const okBtn = node('button', 'btn-ghost', '知道了，收起');
      okBtn.type = 'button';
      okBtn.addEventListener('click', () => {
        externalClosedDecisions.delete(action.decisionId);
        if (expandedItemId === item.id) expandedItemId = null;
        renderAll();
      });
      btnRow.append(okBtn);
      col.append(btnRow);
      panel.append(col);
      return panel;
    }

    const draft = getDecisionDraft(action);
    const busy = inFlightActions.has('decision:' + action.decisionId);
    const left = node('div', 'ip-col');
    const badges = node('div', 'ip-badges');
    badges.append(node('span', 'pill warn', '结构化待拍板'));
    badges.append(node('span', 'pill calm tnum', '已等待 ' + formatDurationShort(currentNow() - action.createdAt)));
    if (item.projectName) badges.append(node('span', 'pill calm', item.projectName));
    left.append(badges);
    left.append(node('h4', 'ip-title', action.title));
    left.append(node('div', 'ip-body', action.summary || '请根据下方候选方案做出决策。'));

    const right = node('div', 'ip-col');
    const optsWrap = node('div', 'dec-opts');
    for (const opt of action.options || []) {
      const selected = !draft.customMode && draft.selectedOptionId === opt.id;
      const optBtn = node('button', 'dec-opt' + (selected ? ' selected' : ''));
      optBtn.type = 'button';
      optBtn.disabled = !canWrite || busy;
      optBtn.append(node('span', 'dec-radio', selected ? '●' : '○'));
      const optBody = node('div', 'dec-opt-body');
      const optHead = node('div', 'dec-opt-head');
      optHead.append(node('span', '', opt.label));
      if (opt.recommended) optHead.append(node('span', 'pill ok', '推荐'));
      optBody.append(optHead);
      if (opt.description) optBody.append(node('div', 'dec-opt-desc', opt.description));
      optBtn.append(optBody);
      optBtn.addEventListener('click', () => {
        draft.customMode = false;
        draft.selectedOptionId = opt.id;
        draft.feedback = '';
        renderAll();
      });
      optsWrap.append(optBtn);
    }
    const customBtn = node('button', 'dec-opt' + (draft.customMode ? ' selected' : ''));
    customBtn.type = 'button';
    customBtn.disabled = !canWrite || busy;
    customBtn.append(node('span', 'dec-radio', draft.customMode ? '●' : '○'));
    const customBody = node('div', 'dec-opt-body');
    customBody.append(node('div', 'dec-opt-head', '其他方案 / 自定义批示'));
    customBody.append(node('div', 'dec-opt-desc', '在下方填写你的具体指令或补充方案'));
    customBtn.append(customBody);
    customBtn.addEventListener('click', () => {
      draft.customMode = true;
      draft.feedback = '';
      renderAll();
    });
    optsWrap.append(customBtn);
    right.append(optsWrap);

    const noteInput = node('textarea', 'fc-input');
    noteInput.rows = 2;
    noteInput.placeholder = draft.customMode ? '请输入你的自定义决策或要求（必填）…' : '补充备注或额外约束（可选）…';
    noteInput.value = draft.note || '';
    noteInput.disabled = !canWrite || busy;
    noteInput.addEventListener('input', () => {
      draft.note = noteInput.value;
    });
    right.append(noteInput);

    if (action.feishuBound) {
      const chkLabel = node('label', 'inline-check');
      const chk = node('input', '');
      chk.type = 'checkbox';
      chk.checked = Boolean(draft.mirrorToFeishu);
      chk.disabled = !canWrite || busy;
      chk.addEventListener('change', () => { draft.mirrorToFeishu = Boolean(chk.checked); });
      chkLabel.append(chk, node('span', '', '同步拍板结果到飞书项目群'));
      right.append(chkLabel);
    }

    if (draft.feedback) {
      right.append(node('div', 'form-feedback ' + (draft.feedbackTone || ''), draft.feedback));
    }

    const actionsRow = node('div', 'btn-row');
    const confirmBtn = node('button', 'btn-cta', busy ? '提交中…' : '确认拍板');
    confirmBtn.type = 'button';
    confirmBtn.disabled = !canWrite || busy;
    confirmBtn.addEventListener('click', () => void submitDecisionResponse(item, action, 'resolved'));
    const dismissBtn = node('button', 'btn-ghost', '忽略关闭');
    dismissBtn.type = 'button';
    dismissBtn.disabled = !canWrite || busy;
    dismissBtn.addEventListener('click', () => void submitDecisionResponse(item, action, 'dismissed'));
    actionsRow.append(confirmBtn, dismissBtn);
    if (inDrawer && canWrite && (item.kind === 'business_task' || (drawerDetail?.workers || []).length > 0)) {
      const askFirstBtn = node('button', 'btn-ghost', '拍板前先单独问执行者');
      askFirstBtn.type = 'button';
      askFirstBtn.id = 'drawer-ask-before-decide';
      askFirstBtn.addEventListener('click', () => openAskForPrimaryWorker());
      actionsRow.append(askFirstBtn);
    }
    if (!inDrawer) {
      const detailBtn = node('button', 'btn-ghost', '打开完整详情');
      detailBtn.type = 'button';
      detailBtn.addEventListener('click', () => openItemDrawer(item, 'overview'));
      actionsRow.append(detailBtn);
    }
    if (!canWrite) actionsRow.append(node('span', 'muted-note', '只读模式：不可提交拍板'));
    right.append(actionsRow);

    panel.append(left, right);
    return panel;
  }

  if (action.kind === 'native_approval') {
    const busy = inFlightActions.has('approval:' + action.actorId + ':' + action.requestId);
    const left = node('div', 'ip-col');
    const badges = node('div', 'ip-badges');
    const kindLabel = action.requestKind === 'permissions' ? '原生权限确认' : '原生执行审批';
    badges.append(node('span', 'pill warn', kindLabel));
    badges.append(node('span', 'pill calm', action.channelMode === 'workbench' ? '工作台独占审批' : '工作台 + 飞书双端同步'));
    badges.append(node('span', 'pill calm tnum', '已等待 ' + formatDurationShort(currentNow() - action.observedAt)));
    if (action.expiresAt) badges.append(node('span', 'pill calm tnum', formatRemaining(action.expiresAt)));
    left.append(badges);
    left.append(node('h4', 'ip-title', action.actorTitle + ' 请求' + kindLabel));
    const kv = node('div', 'kv-box');
    const addKv = (k, v, isCode) => {
      const line = node('div', 'kv-line');
      line.append(node('span', 'kv-k', k));
      line.append(node('span', isCode ? 'kv-code' : '', v));
      kv.append(line);
    };
    addKv('请求内容', action.prompt, true);
    addKv('校验栅栏', 'req:' + action.requestId + ' · turn:' + action.turnId + ' · epoch:' + action.connectionEpoch, true);
    left.append(kv);

    const right = node('div', 'ip-col');
    right.append(node('div', 'ip-body', '提交后通过幂等队列并校验当前回合与连接代际栅栏，防止过期误批；状态变化将在顶部回执区实时追踪。'));
    const actionsRow = node('div', 'btn-row');
    const approveBtn = node('button', 'btn-cta', busy ? '提交中…' : '允许执行');
    approveBtn.type = 'button';
    approveBtn.disabled = !canWrite || busy;
    approveBtn.addEventListener('click', () => void submitApprovalDecision(item, action, 'approve'));
    const rejectBtn = node('button', 'btn-ghost danger', '拒绝执行');
    rejectBtn.type = 'button';
    rejectBtn.disabled = !canWrite || busy;
    rejectBtn.addEventListener('click', () => void submitApprovalDecision(item, action, 'reject'));
    actionsRow.append(approveBtn, rejectBtn);
    if (!inDrawer) {
      const l3Btn = node('button', 'btn-ghost', 'L3 查看上下文');
      l3Btn.type = 'button';
      l3Btn.addEventListener('click', () => openItemDrawer(item, 'diagnostics'));
      actionsRow.append(l3Btn);
    }
    if (!canWrite) actionsRow.append(node('span', 'muted-note', '只读模式：不可执行审批'));
    if (action.chatId && /^oc_[A-Za-z0-9_-]+$/.test(action.chatId)) {
      const fLink = node('a', 'btn-ghost', '打开飞书群 ↗');
      fLink.href = 'https://applink.feishu.cn/client/chat/open?openChatId=' + encodeURIComponent(action.chatId);
      fLink.target = '_blank';
      fLink.rel = 'noreferrer';
      actionsRow.append(fLink);
    }
    const extSrc = safeHttpUrl(item.sourceUrl);
    if (extSrc) {
      const sLink = node('a', 'btn-ghost', '原始来源 ↗');
      sLink.href = extSrc;
      sLink.target = '_blank';
      sLink.rel = 'noreferrer';
      actionsRow.append(sLink);
    }
    right.append(actionsRow);

    panel.append(left, right);
    return panel;
  }

  if (action.kind === 'native_question') {
    const draft = getQuestionDraft(action);
    const busy = inFlightActions.has('question:' + action.actorId + ':' + action.requestId);
    const left = node('div', 'ip-col');
    const badges = node('div', 'ip-badges');
    badges.append(node('span', 'pill warn', '等待回答'));
    badges.append(node('span', 'pill calm tnum', '已等待 ' + formatDurationShort(currentNow() - action.observedAt)));
    left.append(badges);
    left.append(node('h4', 'ip-title', action.actorTitle + ' 等待你的答复'));
    left.append(node('div', 'kv-box', action.prompt));

    const right = node('div', 'ip-col');
    const input = node('textarea', 'fc-input');
    input.rows = 3;
    input.placeholder = '直接输入你的回答，提交后将自动投递给该执行者继续推进…';
    input.value = draft.text || '';
    input.disabled = !canWrite || busy;
    input.addEventListener('input', () => { draft.text = input.value; });
    right.append(input);
    if (draft.feedback) right.append(node('div', 'form-feedback ' + (draft.feedbackTone || ''), draft.feedback));
    const actionsRow = node('div', 'btn-row');
    const sendBtn = node('button', 'btn-cta', busy ? '发送中…' : '提交回复');
    sendBtn.type = 'button';
    sendBtn.disabled = !canWrite || busy;
    sendBtn.addEventListener('click', () => void submitQuestionReply(item, action));
    actionsRow.append(sendBtn);
    if (!inDrawer) {
      const detailBtn = node('button', 'btn-ghost', '查看详情');
      detailBtn.type = 'button';
      detailBtn.addEventListener('click', () => openItemDrawer(item, 'overview'));
      actionsRow.append(detailBtn);
    }
    right.append(actionsRow);

    panel.append(left, right);
    return panel;
  }

  if (action.kind === 'incident') {
    const draft = getIncidentDraft(action);
    const left = node('div', 'ip-col');
    const badges = node('div', 'ip-badges');
    const subLabels = {
      uncertain_barrier: '未确认投递屏障',
      failed: '执行失败',
      paused: '人工暂停',
      watchdog_interrupted: '看门狗超时已中断',
      watchdog_hard_stall: '看门狗严重卡顿',
      watchdog_warn_stall: '看门狗疑似卡顿',
    };
    badges.append(node('span', action.subKind === 'watchdog_warn_stall' ? 'pill warn' : 'pill err', subLabels[action.subKind] || '异常阻塞'));
    badges.append(node('span', 'pill calm tnum', '持续 ' + formatDurationShort(currentNow() - action.sinceAt)));
    left.append(badges);
    left.append(node('h4', 'ip-title', action.actorTitle + ' · ' + (subLabels[action.subKind] || '异常')));
    const kv = node('div', 'kv-box');
    const addKv = (k, v, isCode) => {
      const line = node('div', 'kv-line');
      line.append(node('span', 'kv-k', k));
      line.append(node('span', isCode ? 'kv-code' : '', v));
      kv.append(line);
    };
    addKv('阻塞原因', action.detail || '执行状态异常', false);
    if (action.stuckTool) {
      addKv('卡住工具', action.stuckTool.label + (action.stuckTool.text ? ' · ' + action.stuckTool.text : ''), true);
    }
    if (action.currentStepTitle) {
      addKv('计划步骤', action.currentStepTitle, false);
    }
    if (action.barrierCount > 0) {
      addKv('未确认屏障', action.barrierCount + ' 条输入被拦截防重', false);
    }
    if (action.recoveryAttempts > 0) {
      addKv('自动重试', '已重试 ' + action.recoveryAttempts + ' 次', false);
    }
    left.append(kv);

    const right = node('div', 'ip-col');
    const noteInput = node('input', 'fc-input');
    noteInput.type = 'text';
    noteInput.placeholder = '可选：附加说明（中断/交由协调者接管时一并记录）…';
    noteInput.value = draft.note || '';
    noteInput.disabled = !canWrite;
    noteInput.addEventListener('input', () => { draft.note = noteInput.value; });
    right.append(noteInput);
    if (draft.feedback) right.append(node('div', 'form-feedback ' + (draft.feedbackTone || ''), draft.feedback));

    const actionsRow = node('div', 'btn-row');
    if (action.subKind === 'uncertain_barrier' || action.barrierCount > 0) {
      const relBtn = node('button', 'btn-cta', '释放投递屏障');
      relBtn.type = 'button';
      relBtn.disabled = !canWrite || inFlightActions.has('ctrl:' + action.actorId + ':release_uncertain');
      relBtn.addEventListener('click', () => void submitControlAction(item, action.actorId, 'release_uncertain', draft.note.trim() || undefined));
      actionsRow.append(relBtn);
    }
    if (action.subKind === 'watchdog_hard_stall' || action.subKind === 'watchdog_warn_stall') {
      const intBtn = node('button', 'btn-cta', '立即中断本轮');
      intBtn.type = 'button';
      intBtn.disabled = !canWrite || inFlightActions.has('ctrl:' + action.actorId + ':interrupt');
      intBtn.addEventListener('click', () => void submitControlAction(item, action.actorId, 'interrupt', draft.note.trim() || '工作台手动中断卡顿回合'));
      const pauseBtn = node('button', 'btn-ghost danger', '暂停执行');
      pauseBtn.type = 'button';
      pauseBtn.disabled = !canWrite || inFlightActions.has('ctrl:' + action.actorId + ':pause');
      pauseBtn.addEventListener('click', () => void submitControlAction(item, action.actorId, 'pause', draft.note.trim() || '工作台人工暂停'));
      actionsRow.append(intBtn, pauseBtn);
    } else if (action.subKind === 'failed' || action.subKind === 'paused' || action.subKind === 'watchdog_interrupted') {
      const resBtn = node('button', 'btn-cta', '恢复执行');
      resBtn.type = 'button';
      resBtn.disabled = !canWrite || inFlightActions.has('ctrl:' + action.actorId + ':resume');
      resBtn.addEventListener('click', () => void submitControlAction(item, action.actorId, 'resume', draft.note.trim() || undefined));
      actionsRow.append(resBtn);
    }
    if (action.projectId) {
      const handoffBtn = node('button', 'btn-ghost', '交由协调者接管');
      handoffBtn.type = 'button';
      handoffBtn.disabled = !canWrite || inFlightActions.has('handoff:' + action.actorId);
      handoffBtn.addEventListener('click', () => void submitIncidentHandoff(item, action));
      actionsRow.append(handoffBtn);
    }
    const l3Btn = node('button', 'btn-ghost', '打开 L3 排障');
    l3Btn.type = 'button';
    l3Btn.addEventListener('click', () => openItemDrawer(item, 'diagnostics'));
    actionsRow.append(l3Btn);
    if (!canWrite) actionsRow.append(node('span', 'muted-note', '只读模式'));
    right.append(actionsRow);

    panel.append(left, right);
    return panel;
  }

  return null;
}

function clipShortLabel(text, maxLen) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return clean.slice(0, Math.max(1, maxLen - 1)) + '…';
}

function buildItemMicroTags(item) {
  const tags = [];
  const depTitles = Array.isArray(item.activeDependencyTitles)
    ? item.activeDependencyTitles.map(t => String(t || '').trim()).filter(Boolean)
    : [];
  const depCount = depTitles.length || item.unsatisfiedDependencyCount || 0;
  if (depCount > 0) {
    const depText = depTitles.length === 1
      ? '等前置：' + clipShortLabel(depTitles[0], 24)
      : depTitles.length > 1
        ? '等前置：' + clipShortLabel(depTitles[0], 20) + ' +' + (depTitles.length - 1)
        : '前置依赖 ' + depCount;
    const depTag = node('span', 'micro-tag dep tnum', depText);
    if (depTitles.length > 0) depTag.title = '等待前置任务：' + depTitles.join('、');
    tags.push(depTag);
  }
  const watches = Array.isArray(item.watches)
    ? item.watches.map(summarizeWatchForUi).filter(Boolean)
    : [];
  for (const w of watches.slice(0, 2)) {
    const safeUrl = safeHttpUrl(w.url);
    const watchTag = node(
      safeUrl ? 'a' : 'span',
      'micro-tag watch tone-' + w.tone + ' tnum',
      '监听 ' + w.shortLabel + ' · ' + w.stateLabel,
    );
    if (safeUrl) {
      watchTag.href = safeUrl;
      watchTag.target = '_blank';
      watchTag.rel = 'noopener noreferrer';
      watchTag.addEventListener('click', ev => {
        if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation();
      });
    }
    watchTag.dataset.watchRef = w.ref;
    watchTag.title = formatWatchTooltip(w);
    tags.push(watchTag);
  }
  if (watches.length > 2) {
    const moreTag = node('span', 'micro-tag watch tone-calm tnum', '+' + (watches.length - 2));
    moreTag.title = watches.map(formatWatchTooltip).join('\n');
    tags.push(moreTag);
  }
  if ((item.activeWorkerCount || 0) > 0) {
    tags.push(node('span', 'micro-tag run tnum', '运行中 ' + item.activeWorkerCount));
  }
  if ((item.idleActiveWorkerCount || 0) > 0 && item.supervisory?.status !== 'archived') {
    tags.push(node('span', 'micro-tag idle tnum', '闲置待续 ' + item.idleActiveWorkerCount));
  }
  if (tags.length === 0) return null;
  const row = node('div', 'meta-micro-row');
  row.append(...tags);
  return row;
}

function waitingFilterBucketOf(item) {
  if (item.waitingCategory && WAITING_CATEGORY_LABELS[item.waitingCategory]) {
    return 'cat:' + item.waitingCategory;
  }
  if ((item.unsatisfiedDependencyCount || 0) > 0) {
    return 'cat:dependency';
  }
  const sub = item.supervisory?.subStatus;
  if (sub === 'awaiting_coordinator') return 'sub:awaiting_coordinator';
  if (sub === 'pending_dispatch') return 'sub:pending_dispatch';
  if (sub === 'slot_queued') return 'cat:resource';
  return 'unclassified';
}

function matchesWaitingSubFilter(item, subKey) {
  if (!subKey || subKey === 'all') return true;
  return waitingFilterBucketOf(item) === subKey;
}

function buildListRow(item) {
  const wrap = node('div', 'm-item-wrap');
  wrap.dataset.itemId = item.id;
  const isExpanded = expandedItemId === item.id && Boolean(item.inlineAction);
  if (isExpanded) setClass(wrap, 'expanded', true);

  const row = node('div', 'm-row');
  if (item.supervisory.status === 'archived') setClass(row, 'is-archived', true);

  // Col 1: Status + Aging
  const colStatus = node('div', 'col-status');
  const tone = item.supervisory.tone || 'calm';
  const stLine = node('div', 'st-line ' + tone);
  stLine.append(node('span', 'dot ' + (tone === 'calm' ? '' : tone)));
  stLine.append(node('span', '', item.supervisory.subLabel));
  colStatus.append(stLine);
  const ageText = formatAgingLabel(item.supervisory, item);
  if (ageText) colStatus.append(node('span', 'st-age tnum', ageText));

  // Col 2: Task title + unit tag + project/source
  const colTask = node('div', 'col-task');
  const titleLine = node('div', 'task-title-line');
  const tag = unitTagInfo(item.kind);
  titleLine.append(node('span', tag.cls, tag.label));
  const titleEl = node('span', 'task-title', item.title);
  titleEl.title = item.title;
  titleLine.append(titleEl);
  colTask.append(titleLine);
  const subParts = [item.projectName, item.sourceLabel, item.workersCount > 1 ? item.workersCount + ' 执行者' : ''].filter(Boolean);
  colTask.append(node('div', 'task-sub', subParts.join(' · ')));
  const microTags = buildItemMicroTags(item);
  if (microTags) colTask.append(microTags);

  // Col 3: Decision Summary
  const colSum = node('div', 'col-summary');
  const isStrong = item.supervisory.status === 'needs_decision' || item.supervisory.status === 'blocked';
  const sumMain = node('div', 'sum-main' + (isStrong ? ' strong' : ''), item.decisionSummary?.text || '');
  sumMain.title = item.decisionSummary?.text || '';
  colSum.append(sumMain);
  if (item.decisionSummary?.sourceLabel) {
    colSum.append(node('div', 'sum-src', item.decisionSummary.sourceLabel));
  }

  // Col 4: Node + Live Plan Progress
  const colExec = node('div', 'col-exec');
  const execTop = node('div', 'exec-top');
  if (item.node || item.placementStatus === 'unbound' || item.backend) {
    execTop.append(renderNodeBadge(item.node, item.backend, {
      placementStatus: item.placementStatus,
      candidateNodes: item.candidateNodes,
      queuePriority: item.queuePriority,
    }));
  }
  if (item.backend) {
    execTop.append(node('span', 'muted-note mono', item.backend));
  }
  colExec.append(execTop);
  const plan = item.planProgress;
  if (plan && plan.total > 0) {
    const mini = node('div', 'mini-prog tnum');
    const bar = node('div', 'mini-bar');
    const fill = node('div', 'mini-bar-fill' + (plan.stalled ? ' err' : ''));
    const pct = Math.max(0, Math.min(100, Math.round((plan.completed / plan.total) * 100)));
    fill.style.width = pct + '%';
    bar.append(fill);
    mini.append(bar, node('span', '', plan.completed + '/' + plan.total));
    colExec.append(mini);
  }

  // Col 5: Actions + Updated time
  const colAct = node('div', 'col-actions');
  const primary = primaryActionMeta(item);
  if (primary) {
    const actBtn = node('button', 'act-btn ' + primary.cls, isExpanded ? '收起' : primary.label);
    actBtn.type = 'button';
    actBtn.addEventListener('click', ev => {
      if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation();
      expandedItemId = isExpanded ? null : item.id;
      if (!expandedItemId) rapidClearMode = false;
      renderAll();
    });
    colAct.append(actBtn);
  } else {
    colAct.append(node('span', 'row-time tnum', formatRelativeTime(item.updatedAt)));
  }
  const detailBtn = node('button', 'act-btn ghost', '详情');
  detailBtn.type = 'button';
  detailBtn.addEventListener('click', ev => {
    if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation();
    openItemDrawer(item, 'overview');
  });
  colAct.append(detailBtn);

  row.append(colStatus, colTask, colSum, colExec, colAct);
  row.addEventListener('click', () => {
    if (item.inlineAction) {
      expandedItemId = isExpanded ? null : item.id;
      if (!expandedItemId) rapidClearMode = false;
      renderAll();
    } else {
      openItemDrawer(item, 'overview');
    }
  });
  wrap.append(row);

  if (isExpanded) {
    const inlinePanel = buildInlineActionPanel(item, false);
    if (inlinePanel) wrap.append(inlinePanel);
  }
  return wrap;
}

function buildArchivedSection(archivedItems) {
  if (archivedItems.length === 0) return null;
  const bar = node('div', 'archived-bar');
  const forceExpanded = archivedOpen || statusFilter === 'archived' || searchQuery.trim().length > 0;
  const toggleBtn = node('button', 'archived-toggle');
  toggleBtn.type = 'button';
  const left = node('span', '', (forceExpanded ? '▾ ' : '▸ ') + '已归档工作单元（已交付 / 已转交 / 无需处理 / 已放弃）');
  const right = node('span', 'pill calm tnum', String(archivedItems.length));
  toggleBtn.append(left, right);
  toggleBtn.addEventListener('click', () => {
    archivedOpen = !forceExpanded;
    if (statusFilter === 'archived' && !archivedOpen) statusFilter = '';
    renderBoardHost();
  });
  bar.append(toggleBtn);

  if (forceExpanded) {
    const visible = archivedItems.slice(0, archivedRenderLimit);
    for (const item of visible) {
      bar.append(buildListRow(item));
    }
    if (archivedItems.length > visible.length) {
      const moreBtn = node('button', 'archived-more', '加载更多已归档（还有 ' + (archivedItems.length - visible.length) + ' 条）');
      moreBtn.type = 'button';
      moreBtn.addEventListener('click', () => {
        archivedRenderLimit += ARCHIVED_PAGE_STEP;
        renderBoardHost();
      });
      bar.append(moreBtn);
    }
  }
  return bar;
}

function renderListView(host, items) {
  const activeItems = items.filter(item => item.supervisory.status !== 'archived');
  const archivedItems = items.filter(item => item.supervisory.status === 'archived');

  const frag = document.createDocumentFragment();
  if (activeItems.length === 0 && archivedItems.length === 0) {
    const empty = node('div', 'empty-state');
    empty.append(node('div', '', snapshot ? '当前筛选条件下没有匹配的工作单元' : '正在加载工作台任务全景…'));
    if (statusFilter || kindFilter !== 'all' || onlyPending || searchQuery.trim()) {
      const resetBtn = node('button', 'btn-ghost', '重置全部筛选');
      resetBtn.type = 'button';
      resetBtn.addEventListener('click', () => {
        statusFilter = '';
        kindFilter = 'all';
        onlyPending = false;
        searchQuery = '';
        const inp = $('search-input');
        if (inp) inp.value = '';
        const ks = $('kind-select');
        if (ks) ks.value = 'all';
        renderAll();
      });
      empty.append(resetBtn);
    }
    frag.append(empty);
    host.replaceChildren(frag);
    return;
  }

  if (activeItems.length > 0) {
    const board = node('div', 'master-board');
    const thead = node('div', 'm-thead');
    thead.append(
      node('span', '', '状态 / 等待'),
      node('span', '', '任务 / 归属 / 项目'),
      node('span', '', '当前实质进展或卡点'),
      node('span', '', '节点 / 实时计划'),
      node('span', 'm-thead-actions', '操作 / 更新'),
    );
    board.append(thead);

    for (const statusKey of ACTIVE_BOARD_STATUSES) {
      const group = activeItems.filter(item => item.supervisory.status === statusKey);
      if (group.length === 0) continue;
      const meta = STATUS_META[statusKey];
      const gHead = node('div', 'm-group-head tone-' + meta.tone);
      const gLeft = node('span', '', meta.label + ' (' + group.length + ')');
      const gRight = node('span', 'm-group-sub', meta.hint);
      gHead.append(gLeft, gRight);
      board.append(gHead);
      let visibleGroup = group;
      if (statusKey === 'queued_waiting' && group.length > 1) {
        const bucketCounts = new Map();
        for (const it of group) {
          const key = waitingFilterBucketOf(it);
          bucketCounts.set(key, (bucketCounts.get(key) || 0) + 1);
        }
        const activeBuckets = WAITING_FILTER_BUCKETS
          .filter(b => (bucketCounts.get(b.key) || 0) > 0)
          .map(b => ({ key: b.key, label: b.label + ' (' + bucketCounts.get(b.key) + ')' }));
        if (activeBuckets.length > 1) {
          const subBar = node('div', 'wait-subbar');
          subBar.dataset.section = 'waiting-subfilter';
          const tabs = [
            { key: 'all', label: '全部等待 (' + group.length + ')' },
            ...activeBuckets,
          ];
          if (!tabs.some(t => t.key === waitingSubFilter)) waitingSubFilter = 'all';
          for (const t of tabs) {
            const pill = node('button', 'wait-sub-pill tnum' + (waitingSubFilter === t.key ? ' active' : ''), t.label);
            pill.type = 'button';
            pill.dataset.waitingSubfilter = t.key;
            pill.addEventListener('click', () => {
              waitingSubFilter = t.key;
              renderBoardHost();
            });
            subBar.append(pill);
          }
          board.append(subBar);
          visibleGroup = group.filter(it => matchesWaitingSubFilter(it, waitingSubFilter));
        }
      }
      for (const item of visibleGroup) {
        board.append(buildListRow(item));
      }
    }
    frag.append(board);
  }

  const archivedSec = buildArchivedSection(archivedItems);
  if (archivedSec) frag.append(archivedSec);
  host.replaceChildren(frag);
}

function renderBoardView(host, items) {
  const archivedItems = items.filter(item => item.supervisory.status === 'archived');
  const frag = document.createDocumentFragment();
  const grid = node('div', 'board-grid');

  for (const statusKey of ACTIVE_BOARD_STATUSES) {
    const meta = STATUS_META[statusKey];
    const colItems = items.filter(item => item.supervisory.status === statusKey);
    const col = node('div', 'board-col');
    const head = node('div', 'board-col-head tone-' + meta.tone);
    head.append(node('span', '', meta.short), node('span', 'pill calm tnum', String(colItems.length)));
    col.append(head);

    const cards = node('div', 'board-cards');
    if (colItems.length === 0) {
      cards.append(node('div', 'board-empty', '无'));
    } else {
      for (const item of colItems) {
        const card = node('div', 'b-card');
        card.dataset.itemId = item.id;
        const top = node('div', 'b-card-top');
        const topLeft = node('div', 'b-card-top-left');
        const tag = unitTagInfo(item.kind);
        topLeft.append(node('span', tag.cls, tag.label));
        if (item.supervisory?.subLabel) {
          const subTone = item.supervisory.tone || 'calm';
          topLeft.append(node('span', 'b-card-sub ' + subTone, item.supervisory.subLabel));
        }
        top.append(topLeft);
        const age = formatAgingLabel(item.supervisory, item);
        top.append(node('span', 'muted-note tnum', age || formatRelativeTime(item.updatedAt)));
        card.append(top);
        card.append(node('div', 'b-card-title', item.title));
        card.append(node('div', 'b-card-sum', item.decisionSummary?.text || item.supervisory.subLabel));
        const bMicro = buildItemMicroTags(item);
        if (bMicro) card.append(bMicro);
        const foot = node('div', 'b-card-foot');
        foot.append(node('span', '', item.projectName || item.sourceLabel));
        const primary = primaryActionMeta(item);
        if (primary) {
          const btn = node('button', 'act-btn ' + primary.cls, primary.label);
          btn.type = 'button';
          btn.addEventListener('click', ev => {
            if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation();
            viewMode = 'list';
            expandedItemId = item.id;
            renderAll();
          });
          foot.append(btn);
        } else if (item.node || item.placementStatus === 'unbound') {
          foot.append(renderNodeBadge(item.node, item.backend, {
            placementStatus: item.placementStatus,
            candidateNodes: item.candidateNodes,
            queuePriority: item.queuePriority,
            compact: true,
          }));
        }
        card.append(foot);
        card.addEventListener('click', () => openItemDrawer(item, 'overview'));
        cards.append(card);
      }
    }
    col.append(cards);
    grid.append(col);
  }

  frag.append(grid);
  const archivedSec = buildArchivedSection(archivedItems);
  if (archivedSec) frag.append(archivedSec);
  host.replaceChildren(frag);
}

function isTypingInsideContainer(container) {
  const active = document.activeElement;
  if (!active || !container) return false;
  const tag = String(active.tagName || '').toLowerCase();
  if (tag !== 'input' && tag !== 'textarea' && tag !== 'select') return false;
  if (typeof container.contains === 'function') return container.contains(active);
  return false;
}

function computeBoardHostSig(items) {
  const draftState = expandedItemId ? (() => {
    const expanded = items.find(it => it.id === expandedItemId);
    const act = expanded?.inlineAction;
    if (!act) return null;
    if (act.kind === 'decision') {
      const d = decisionDrafts.get(act.decisionId);
      const ext = externalClosedDecisions.get(act.decisionId);
      return { k: 'd', id: act.decisionId, sel: d?.selectedOptionId, custom: d?.customMode, fb: d?.feedback, ext: Boolean(ext), busy: inFlightActions.has('decision:' + act.decisionId) };
    }
    if (act.kind === 'native_approval') return { k: 'a', busy: inFlightActions.has('approval:' + act.actorId + ':' + act.requestId) };
    if (act.kind === 'native_question') {
      const d = questionDrafts.get(act.actorId + ':' + act.requestId);
      return { k: 'q', fb: d?.feedback, busy: inFlightActions.has('question:' + act.actorId + ':' + act.requestId) };
    }
    if (act.kind === 'incident') {
      const d = incidentDrafts.get(act.actorId);
      return { k: 'i', fb: d?.feedback, busy: [...inFlightActions].filter(k => k.includes(act.actorId)) };
    }
    return null;
  })() : null;

  return JSON.stringify({
    v: viewMode,
    ws: waitingSubFilter,
    e: expandedItemId,
    sf: statusFilter,
    kf: kindFilter,
    op: onlyPending,
    sq: searchQuery,
    ao: archivedOpen,
    al: archivedRenderLimit,
    ia: isInteractive(),
    dr: draftState,
    items: items.map(it => [
      it.id,
      it.kind,
      it.title,
      it.projectName,
      it.sourceLabel,
      it.supervisory?.status,
      it.supervisory?.subStatus,
      it.supervisory?.subLabel,
      it.supervisory?.tone,
      it.supervisory?.agingSinceAt,
      it.decisionSummary?.text,
      it.decisionSummary?.sourceLabel,
      it.node,
      it.placementStatus || '',
      (it.candidateNodes || []).join('|'),
      it.queuePriority || '',
      it.backend,
      it.planProgress?.completed,
      it.planProgress?.total,
      it.planProgress?.stalled,
      it.workersCount,
      it.activeWorkerCount,
      it.idleActiveWorkerCount,
      it.waitingCategory,
      it.waitingSummary,
      it.unsatisfiedDependencyCount,
      (it.activeDependencyTitles || []).join('|'),
      (it.watches || []).map(w => (w.ref || '') + ':' + (w.syncStatus || '') + ':' + (w.remoteState || '')).join('|'),
      it.updatedAt,
      it.inlineAction?.kind,
      it.inlineAction?.kind === 'decision' ? it.inlineAction.decisionId : it.inlineAction?.requestId || it.inlineAction?.subKind || '',
    ]),
  });
}

function renderBoardHost(fromPoll) {
  const host = $('board-host');
  if (!host) return;
  const items = filteredItems();
  if (expandedItemId && !items.some(item => item.id === expandedItemId && item.inlineAction)) {
    const extStillShowing = items.some(item => item.id === expandedItemId && item.inlineAction?.kind === 'decision' && externalClosedDecisions.has(item.inlineAction.decisionId));
    if (!extStillShowing) expandedItemId = null;
  }
  if (fromPoll && (isTypingInsideContainer(host) || hasActiveSelectionInside(host))) {
    return;
  }
  const sig = computeBoardHostSig(items);
  if (fromPoll && sig === lastBoardHostSig) {
    return;
  }

  const mainScroll = $('main-scroll');
  const prevMainTop = mainScroll ? (Number(mainScroll.scrollTop) || 0) : 0;
  const prevGrid = findFirstByClass(host, 'board-grid');
  const prevGridLeft = prevGrid ? (Number(prevGrid.scrollLeft) || 0) : 0;
  const prevGridTop = prevGrid ? (Number(prevGrid.scrollTop) || 0) : 0;

  if (viewMode === 'board') renderBoardView(host, items);
  else renderListView(host, items);
  lastBoardHostSig = sig;

  if (mainScroll && prevMainTop > 0) {
    mainScroll.scrollTop = prevMainTop;
  }
  const nextGrid = findFirstByClass(host, 'board-grid');
  if (nextGrid) {
    if (prevGridLeft > 0) nextGrid.scrollLeft = prevGridLeft;
    if (prevGridTop > 0) nextGrid.scrollTop = prevGridTop;
  }
}

/* =========================================================
   On-Demand L2 / L3 Slide-Over Drawer (Zero SSE in L1 & L2!)
   ========================================================= */

function closeStream() {
  if (stream) {
    try { stream.close(); } catch {}
    stream = null;
  }
  streamState = 'idle';
}

function openItemDrawer(item, initialTab) {
  if (!item) return;
  const target = item.businessTaskId
    ? { kind: 'business', businessTaskId: item.businessTaskId, itemId: item.id }
    : { kind: 'actor', taskId: item.actorId, itemId: item.id };
  openDrawerTarget(target, initialTab || 'overview');
}

function openActorDrawer(taskId, initialTab) {
  if (!taskId) return;
  openDrawerTarget({ kind: 'actor', taskId, itemId: null }, initialTab || 'overview');
}

function openDrawerTarget(target, initialTab) {
  closeEffortPopover();
  const sameTarget = drawerTarget
    && drawerTarget.kind === target.kind
    && (target.kind === 'business' ? drawerTarget.businessTaskId === target.businessTaskId : drawerTarget.taskId === target.taskId);
  drawerTarget = target;
  drawerTab = initialTab === 'diagnostics' ? 'diagnostics' : 'overview';
  if (!sameTarget) {
    l3Scope = 'all';
    unifiedStreamFilter = 'all';
    focusChatMode = false;
    composerSelectedTargetKey = '';
    composerPinnedHistoryWorkerId = null;
    drawerError = '';
    forceUnifiedScrollBottom = false;
    lastRenderedStreamScope = '';
    clearDrawerRenderSigs();
    const drBody = $('dr-body');
    if (drBody) drBody.scrollTop = 0;
  }

  const mask = $('drawer-mask');
  const drawer = $('detail-drawer');
  if (mask) mask.hidden = false;
  if (drawer) {
    drawer.hidden = false;
    applyDrawerWidth(drawerWidth, false);
  }

  if (drawerTab !== 'diagnostics') {
    closeStream();
  }

  const cacheKey = target.kind === 'business' ? 'biz:' + target.businessTaskId : 'actor:' + target.taskId;
  const cached = detailCache.get(cacheKey);
  if (cached && !sameTarget) {
    applyDrawerDetailPayload(cached);
    renderDrawer();
  }
  void reloadDrawerDetail();
}

function closeDrawer() {
  closeEffortPopover();
  closeStream();
  if (drawerAbortController) {
    try { drawerAbortController.abort(); } catch {}
    drawerAbortController = null;
  }
  if (historyAbortController) {
    try { historyAbortController.abort(); } catch {}
    historyAbortController = null;
  }
  drawerTarget = null;
  drawerDetail = null;
  drawerTab = 'overview';
  unifiedStreamFilter = 'all';
  focusChatMode = false;
  composerPinnedHistoryWorkerId = null;
  forceUnifiedScrollBottom = false;
  lastRenderedStreamScope = '';
  clearDrawerRenderSigs();
  const mask = $('drawer-mask');
  const drawer = $('detail-drawer');
  if (mask) mask.hidden = true;
  if (drawer) drawer.hidden = true;
}

function normalizeL3EntriesFromActorDetail(detail) {
  const entries = [];
  for (const msg of detail.messages || []) {
    entries.push({
      id: 'msg:' + msg.id,
      actorId: msg.fromActorId || detail.task?.id || '',
      actorTitle: msg.fromActorTitle || detail.task?.title || '',
      kind: msg.kind === 'agent_message' ? 'agent_message' : msg.kind === 'group_output' ? 'output' : 'input',
      type: msg.kind === 'group_output' ? 'OUTPUT' : 'INPUT',
      label: msg.kind === 'agent_message'
        ? (msg.direction === 'out' ? '发给 ' + (msg.toActorTitle || msg.toActorId || '') : '来自 ' + (msg.fromActorTitle || msg.fromActorId || ''))
        : msg.kind === 'group_output' ? '对外群消息' : (msg.channel === 'dashboard' ? '工作台输入' : '飞书输入'),
      text: msg.text || '',
      createdAt: msg.createdAt ?? null,
      seq: msg.seq ?? 0,
    });
  }
  for (const ev of detail.timeline || []) {
    if (ev.kind === 'plan_update') continue;
    entries.push({
      id: ev.id,
      actorId: ev.taskId || detail.task?.id || '',
      actorTitle: detail.task?.title || '',
      kind: ev.type === 'TOOL_CALL' ? 'tool' : 'execution',
      type: ev.type || 'PHASE',
      label: ev.label || ev.type || '事件',
      text: ev.text || '',
      createdAt: ev.createdAt ?? null,
      seq: ev.seq ?? 0,
    });
  }
  entries.sort((a, b) => ((a.createdAt ?? Infinity) - (b.createdAt ?? Infinity)) || (a.seq - b.seq) || a.id.localeCompare(b.id));
  return entries;
}

function normalizeL3EntriesFromBusinessDetail(detail) {
  return (detail.timeline || []).map(ev => ({
    id: ev.id,
    actorId: ev.actorId || '',
    actorTitle: ev.actorTitle || '',
    kind: ev.type === 'TOOL_CALL' ? 'tool' : ev.kind || 'execution',
    type: ev.type || 'PHASE',
    label: ev.label || ev.type || '事件',
    text: ev.text || '',
    createdAt: ev.createdAt ?? null,
    seq: ev.seq ?? 0,
  }));
}

function applyDrawerDetailPayload(detail) {
  drawerDetail = detail;
  l3Cursor = detail.cursor || '';
  l3HasMore = Boolean(detail.pageInfo?.hasMore);
  l3NextCursor = detail.pageInfo?.nextCursor || null;
  l3HistoryError = '';
  const entries = drawerTarget?.kind === 'business'
    ? normalizeL3EntriesFromBusinessDetail(detail)
    : normalizeL3EntriesFromActorDetail(detail);
  l3Events = entries.slice(-MAX_L3_EVENTS);
  l3IndexById = new Map();
  l3Events.forEach((ev, idx) => l3IndexById.set(ev.id, idx));
}

async function reloadDrawerDetail() {
  if (!drawerTarget) return;
  const target = drawerTarget;
  const token = ++drawerRequestToken;
  if (drawerAbortController) {
    try { drawerAbortController.abort(); } catch {}
  }
  drawerAbortController = typeof AbortController !== 'undefined' ? new AbortController() : null;
  drawerLoading = true;
  drawerError = '';
  renderDrawer();
  try {
    const url = target.kind === 'business'
      ? '/api/business-tasks/' + encodeURIComponent(target.businessTaskId) + '?limit=' + BUSINESS_PAGE_LIMIT
      : '/api/tasks/' + encodeURIComponent(target.taskId) + '?limit=' + ACTOR_PAGE_LIMIT + '&compact=1';
    const res = await fetch(url, drawerAbortController ? { signal: drawerAbortController.signal } : undefined);
    if (token !== drawerRequestToken || !drawerTarget) return;
    if (!res.ok) {
      let errMsg = '加载详情失败 (HTTP ' + res.status + ')';
      try { const j = await res.json(); if (j?.error) errMsg = j.error; } catch {}
      drawerError = errMsg;
      drawerLoading = false;
      renderDrawer();
      return;
    }
    const detail = await res.json();
    if (token !== drawerRequestToken || !drawerTarget) return;
    const cacheKey = target.kind === 'business' ? 'biz:' + target.businessTaskId : 'actor:' + target.taskId;
    detailCache.set(cacheKey, detail);
    if (detailCache.size > DETAIL_CACHE_LIMIT) {
      const oldest = detailCache.keys().next().value;
      if (oldest) detailCache.delete(oldest);
    }
    drawerLoading = false;
    applyDrawerDetailPayload(detail);
    renderDrawer();
    if (drawerTab === 'diagnostics') {
      connectL3Stream();
    } else {
      closeStream();
    }
  } catch (err) {
    if (token !== drawerRequestToken) return;
    if (err && err.name === 'AbortError') return;
    drawerLoading = false;
    drawerError = '加载详情失败：' + String(err?.message || err);
    renderDrawer();
  }
}

async function loadOlderL3History() {
  if (!drawerTarget || !l3HasMore || !l3NextCursor || l3LoadingOlder) return;
  const target = drawerTarget;
  const token = drawerRequestToken;
  l3LoadingOlder = true;
  l3HistoryError = '';
  renderDrawer();
  try {
    const url = target.kind === 'business'
      ? '/api/business-tasks/' + encodeURIComponent(target.businessTaskId) + '/history?before=' + encodeURIComponent(l3NextCursor) + '&limit=' + BUSINESS_PAGE_LIMIT
      : '/api/tasks/' + encodeURIComponent(target.taskId) + '/history?before=' + encodeURIComponent(l3NextCursor) + '&limit=' + ACTOR_PAGE_LIMIT;
    const res = await fetch(url);
    if (token !== drawerRequestToken || !drawerTarget) return;
    if (!res.ok) {
      l3HistoryError = '加载更早历史失败 (HTTP ' + res.status + ')';
      l3LoadingOlder = false;
      renderDrawer();
      return;
    }
    const page = await res.json();
    if (token !== drawerRequestToken || !drawerTarget) return;
    const older = target.kind === 'business'
      ? normalizeL3EntriesFromBusinessDetail({ timeline: page.timeline || [] })
      : normalizeL3EntriesFromActorDetail({ task: drawerDetail?.task, messages: page.messages || [], timeline: page.timeline || [] });
    const merged = [];
    const seen = new Set();
    for (const ev of [...older, ...l3Events]) {
      if (seen.has(ev.id)) continue;
      seen.add(ev.id);
      merged.push(ev);
    }
    l3Events = merged.slice(-MAX_L3_EVENTS);
    l3IndexById = new Map();
    l3Events.forEach((ev, idx) => l3IndexById.set(ev.id, idx));
    l3HasMore = Boolean(page.pageInfo?.hasMore);
    l3NextCursor = page.pageInfo?.nextCursor || null;
    l3LoadingOlder = false;
    renderDrawer();
  } catch (err) {
    if (token !== drawerRequestToken) return;
    l3LoadingOlder = false;
    l3HistoryError = '加载历史失败：' + String(err?.message || err);
    renderDrawer();
  }
}

function connectL3Stream() {
  closeStream();
  if (!drawerTarget || drawerTab !== 'diagnostics' || typeof EventSource === 'undefined') return;
  const target = drawerTarget;
  const after = l3Cursor || '0:0';
  let url = '';
  if (target.kind === 'business') {
    url = '/api/events?businessTaskId=' + encodeURIComponent(target.businessTaskId) + '&after=' + encodeURIComponent(after);
  } else {
    const threadId = drawerDetail?.threadId ?? snapshotIndex.taskById.get(target.taskId)?.threadId ?? '';
    url = '/api/events?taskId=' + encodeURIComponent(target.taskId)
      + '&threadId=' + encodeURIComponent(threadId || '')
      + '&after=' + encodeURIComponent(after);
  }
  const token = drawerRequestToken;
  const es = new EventSource(url);
  stream = es;
  streamState = 'connecting';
  es.onopen = () => {
    if (stream !== es || token !== drawerRequestToken) return;
    streamState = 'live';
    const badge = $('l3-stream-pill');
    if (badge) {
      badge.textContent = '● SSE 实时流已连接';
      setClass(badge, 'ok', true);
    }
  };
  es.onerror = () => {
    if (stream !== es || token !== drawerRequestToken) return;
    streamState = 'reconnecting';
    const badge = $('l3-stream-pill');
    if (badge) {
      badge.textContent = '○ SSE 重连中…';
      setClass(badge, 'ok', false);
    }
  };
  es.addEventListener('execution', msg => {
    if (stream !== es || token !== drawerRequestToken) return;
    let ev = null;
    try { ev = JSON.parse(msg.data); } catch { return; }
    if (!ev) return;
    if (ev.kind === 'plan_update') {
      const parsed = parsePlanText(ev.text);
      if (parsed && ev.taskId) {
        livePlans.set(ev.taskId, {
          threadId: ev.threadId,
          turnId: ev.turnId,
          explanation: parsed.explanation || null,
          steps: parsed.steps,
          totalCount: parsed.totalCount,
          completedCount: parsed.completedCount,
          inProgressCount: parsed.inProgressCount,
          pendingCount: parsed.pendingCount,
          skippedCount: parsed.skippedCount,
          failedCount: parsed.failedCount,
          currentStepIndex: parsed.currentStepIndex,
          currentStepTitle: parsed.currentStepTitle,
          currentStepStartedAt: parsed.currentStepStartedAt,
          updatedAt: parsed.updatedAt || Date.now(),
          isAllCompleted: parsed.totalCount > 0 && parsed.pendingCount === 0 && parsed.inProgressCount === 0 && parsed.failedCount === 0,
          hasActiveStep: parsed.currentStepIndex !== null,
          stalled: false,
          stallLevel: null,
          stallLabel: null,
          stallDetail: null,
        });
        renderBoardHost(true);
      }
      return;
    }
    const id = 'live:' + (ev.taskId || '') + ':' + (ev.key || (ev.seq + ':' + (ev.createdAt || '')));
    const mapped = {
      id,
      actorId: ev.taskId || '',
      actorTitle: snapshotIndex.taskById.get(ev.taskId)?.title
        || (drawerDetail?.task?.id === ev.taskId ? (drawerDetail.task.displayTitle || drawerDetail.task.title) : '')
        || drawerDetail?.workers?.find?.(w => w.id === ev.taskId)?.displayTitle
        || resolveDrawerSupervisoryItem()?.title
        || ev.taskId || '',
      kind: ev.kind === 'tool_start' || ev.kind === 'tool_end' ? 'tool' : 'execution',
      type: ev.type || (ev.kind === 'tool_start' || ev.kind === 'tool_end' ? 'TOOL_CALL' : ev.kind === 'error' ? 'BLOCKER' : 'NARRATIVE'),
      label: ev.label || ev.kind || '事件',
      text: String(ev.text || ''),
      createdAt: ev.createdAt ?? Date.now(),
      seq: ev.seq ?? 0,
    };
    const existingIdx = l3IndexById.get(id);
    if (existingIdx !== undefined) {
      l3Events[existingIdx] = mapped;
    } else {
      l3Events.push(mapped);
      if (l3Events.length > MAX_L3_EVENTS) {
        l3Events = l3Events.slice(-MAX_L3_EVENTS);
        l3IndexById = new Map();
        l3Events.forEach((item, idx) => l3IndexById.set(item.id, idx));
      } else {
        l3IndexById.set(id, l3Events.length - 1);
      }
    }
    if (drawerTab === 'diagnostics') {
      renderL3BodyInto($('dr-body'));
    }
  });
  es.addEventListener('reset', () => {
    if (stream !== es || token !== drawerRequestToken) return;
    closeStream();
    void reloadDrawerDetail();
  });
}

function resolveDrawerSupervisoryItem() {
  if (!drawerTarget) return null;
  if (drawerTarget.itemId && snapshotIndex.itemById.has(drawerTarget.itemId)) {
    return snapshotIndex.itemById.get(drawerTarget.itemId);
  }
  if (drawerTarget.kind === 'business') {
    return snapshotIndex.itemById.get('biz:' + drawerTarget.businessTaskId) || null;
  }
  return snapshotIndex.itemById.get('worker:' + drawerTarget.taskId) || null;
}

function closeEffortPopover() {
  if (effortPopoverState && effortPopoverState.el) {
    const pop = effortPopoverState.el;
    if (typeof pop.remove === 'function') {
      pop.remove();
    } else {
      pop.hidden = true;
      if (pop.parentNode && typeof pop.parentNode.removeChild === 'function') {
        pop.parentNode.removeChild(pop);
      }
    }
  }
  const stray = $('effort-popover');
  if (stray && stray !== effortPopoverState?.el) {
    if (typeof stray.remove === 'function') stray.remove();
    else stray.hidden = true;
  }
  effortPopoverState = null;
}

function patchLocalActorExecution(actorId, nextExecution) {
  if (!actorId || !nextExecution) return;
  const applyTo = obj => {
    if (obj && obj.id === actorId) {
      obj.execution = { ...nextExecution };
    }
  };
  if (drawerDetail) {
    applyTo(drawerDetail.task);
    applyTo(drawerDetail.coordinator);
    for (const w of drawerDetail.workers || []) applyTo(w);
    for (const w of drawerDetail.businessTask?.workers || []) applyTo(w);
  }
  const snapTask = snapshotIndex.taskById.get(actorId);
  if (snapTask) snapTask.execution = { ...nextExecution };
  for (const biz of snapshotIndex.businessById.values()) {
    for (const w of biz.workers || []) applyTo(w);
  }
}

async function submitReasoningEffort(actorId, effort, ownerLabel, isRunning) {
  const actionKey = 'effort:' + actorId;
  if (inFlightActions.has(actionKey)) return;
  inFlightActions.add(actionKey);
  const idem = makeIdempotencyKey('effort');
  const meta = EFFORT_META[effort] || { label: effort, code: effort };
  closeEffortPopover();
  try {
    const res = await postJson(
      '/api/tasks/' + encodeURIComponent(actorId) + '/reasoning-effort',
      { reasoningEffort: effort, idempotencyKey: idem },
      idem,
    );
    if (res.ok && res.payload?.execution) {
      patchLocalActorExecution(actorId, res.payload.execution);
      const timing = res.payload.appliesOn === 'next_turn' ? '下一回合生效' : '下次交互生效';
      showToast('已将「' + ownerLabel + '」推理强度设为「' + meta.label + ' (' + effort + ')」，' + timing);
      renderDrawer();
      void refreshSnapshot(true);
    } else {
      const msg = res.payload?.error || ('调整推理强度失败 (HTTP ' + res.status + ')');
      showToast(msg);
    }
  } catch (err) {
    showToast('调整推理强度失败：' + String(err?.message || err));
  } finally {
    inFlightActions.delete(actionKey);
  }
}

function openEffortPopover(anchorEl, actorId, execution, ownerLabel, isRunning) {
  if (effortPopoverState && effortPopoverState.anchorEl === anchorEl) {
    closeEffortPopover();
    return;
  }
  closeEffortPopover();
  const allowed = Array.isArray(execution?.allowedEfforts) ? execution.allowedEfforts : [];
  if (!actorId || allowed.length <= 1 || !isInteractive()) return;

  const pop = node('div', 'effort-popover');
  pop.id = 'effort-popover';
  pop.dataset.actorId = actorId;
  pop.addEventListener('click', ev => {
    if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation();
  });

  const head = node('div', 'effort-pop-head');
  head.append(
    node('div', 'effort-pop-title', '调整推理强度 · ' + ownerLabel),
    node('div', 'effort-pop-sub', execution.model + ' · ' + formatPlacementLabel(execution, null, false) + ' (' + execution.backend + ')'),
  );
  pop.append(head);

  const list = node('div', 'effort-opt-list');
  for (const eff of allowed) {
    const meta = EFFORT_META[eff] || { label: eff, code: eff, desc: '' };
    const active = execution.reasoningEffort === eff;
    const opt = node('button', 'effort-opt' + (active ? ' active' : ''));
    opt.type = 'button';
    opt.dataset.effort = eff;
    const left = node('div', 'effort-opt-left');
    const nameRow = node('div', 'effort-opt-name');
    nameRow.append(node('span', 'effort-tag ' + eff, meta.label), node('span', 'mono', meta.code));
    left.append(nameRow);
    if (meta.desc) left.append(node('div', 'effort-opt-desc', meta.desc));
    opt.append(left, node('span', '', active ? '✓' : ''));
    opt.addEventListener('click', () => {
      if (execution.reasoningEffort === eff) {
        closeEffortPopover();
        return;
      }
      void submitReasoningEffort(actorId, eff, ownerLabel, isRunning);
    });
    list.append(opt);
  }
  pop.append(list);

  pop.append(node('div', 'effort-pop-foot', isRunning
    ? '当前执行者正在运行中，调档后会在下一回合生效，不中断当前步骤。'
    : '修改后将在下一次发送追问或恢复执行时自动应用新推理强度。'));

  const host = (document.body && typeof document.body.append === 'function')
    ? document.body
    : $('detail-drawer');
  if (host && typeof host.append === 'function') {
    host.append(pop);
  }

  if (typeof anchorEl.getBoundingClientRect === 'function' && typeof pop.getBoundingClientRect === 'function') {
    const rect = anchorEl.getBoundingClientRect();
    const popRect = pop.getBoundingClientRect();
    const vh = getViewportHeight();
    const vw = getViewportWidth();
    let top = rect.bottom + 6;
    if (top + popRect.height > vh - 12) {
      top = Math.max(12, rect.top - popRect.height - 6);
    }
    let leftPos = rect.left;
    if (leftPos + popRect.width > vw - 12) {
      leftPos = Math.max(12, vw - popRect.width - 12);
    }
    pop.style.top = top + 'px';
    pop.style.left = leftPos + 'px';
  }

  effortPopoverState = { anchorEl, el: pop, actorId };
}

function renderModelEffortChip(actorId, execution, ownerLabel, editable, isRunning) {
  if (!execution || !execution.model) return null;
  const eff = execution.reasoningEffort || 'default';
  const meta = EFFORT_META[eff] || { label: eff, code: eff };
  const allowed = Array.isArray(execution.allowedEfforts) ? execution.allowedEfforts : [];
  const canEdit = Boolean(editable && isInteractive() && actorId && allowed.length > 1);
  const chip = node(canEdit ? 'button' : 'span', 'model-chip' + (canEdit ? ' editable' : ''));
  chip.dataset.actorId = actorId || '';
  chip.dataset.effort = eff;
  if (canEdit) {
    chip.type = 'button';
    chip.title = '点击调整「' + ownerLabel + '」的推理强度（当前：' + execution.model + ' / ' + eff + '）';
    chip.addEventListener('click', ev => {
      if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation();
      openEffortPopover(chip, actorId, execution, ownerLabel, isRunning);
    });
  } else {
    chip.title = '模型与推理强度：' + execution.model + ' / ' + eff;
  }
  chip.append(
    node('span', 'model-chip-name', execution.model),
    node('span', 'model-chip-sep', '·'),
    node('span', 'effort-tag ' + eff, '推理 ' + meta.label),
  );
  if (canEdit) chip.append(node('span', '', '▾'));
  return chip;
}

function buildPlanStepsSection(plan, stall) {
  const wrap = node('div', 'todo-list');
  if (!plan || !Array.isArray(plan.steps) || plan.steps.length === 0) return wrap;
  const progRow = node('div', 'todo-progress-row');
  progRow.append(node('span', 'muted-note', '实时执行计划' + (plan.explanation ? ' · ' + plan.explanation : '')));
  const progRight = node('div', 'todo-progress-right tnum');
  const prog = node('progress', 'todo-progress' + (plan.stalled ? ' stalled' : plan.completedCount < plan.totalCount ? ' running' : ''));
  if (typeof prog.setAttribute === 'function') {
    prog.setAttribute('max', String(plan.totalCount));
    prog.setAttribute('value', String(plan.completedCount));
  }
  prog.max = plan.totalCount;
  prog.value = plan.completedCount;
  progRight.append(prog, node('span', 'muted-note', plan.completedCount + '/' + plan.totalCount + ' 步完成'));
  progRow.append(progRight);
  wrap.append(progRow);
  plan.steps.forEach((step, idx) => {
    const isStalled = Boolean(plan.stalled && plan.currentStepIndex === idx);
    const isHard = isStalled && (plan.stallLevel === 'hard_warn' || stall?.level === 'hard_warn');
    const isDone = step.status === 'done' || step.status === 'skipped';
    const isFailed = step.status === 'failed';
    const isActive = step.status === 'in_progress';
    const cls = isHard
      ? 'stalled-hard'
      : isStalled
        ? 'stalled'
        : isDone
          ? 'done'
          : isFailed
            ? 'failed'
            : isActive
              ? 'active'
              : 'pending';
    const row = node('div', 'todo-step ' + cls);
    const left = node('div', 'todo-step-left');
    const icon = step.status === 'done'
      ? '✓'
      : step.status === 'skipped'
        ? '—'
        : isFailed
          ? '✕'
          : isStalled
            ? '!'
            : isActive
              ? '▸'
              : '○';
    left.append(node('span', 'step-ico ' + cls, icon), node('span', '', step.title));
    row.append(left);
    if (isStalled && (plan.stallLabel || stall?.label)) {
      row.append(node('span', 'pill ' + (isHard ? 'err' : 'warn') + ' tnum', plan.stallLabel || stall.label));
    }
    wrap.append(row);
  });
  return wrap;
}

function isWorkerActiveOrWaiting(w) {
  if (!w || isWorkerSuperseded(w)) return false;
  const sup = w.supervisory || fallbackActorSupervisory(w);
  return w.status === 'running'
    || w.executionStatus === 'running'
    || sup.status === 'needs_decision'
    || sup.status === 'blocked'
    || sup.status === 'in_progress'
    || sup.status === 'queued_waiting';
}

function partitionDrawerWorkers(workers) {
  if (!Array.isArray(workers) || workers.length === 0) {
    return { primary: null, prior: [] };
  }
  if (workers.length === 1) {
    return isWorkerSuperseded(workers[0])
      ? { primary: null, prior: [workers[0]] }
      : { primary: workers[0], prior: [] };
  }
  const active = [];
  workers.forEach((w, idx) => {
    if (isWorkerActiveOrWaiting(w)) {
      active.push({ w, idx, sup: w.supervisory || fallbackActorSupervisory(w) });
    }
  });
  let primary = null;
  if (active.length > 0) {
    active.sort((a, b) => (b.sup.rank - a.sup.rank) || ((b.w.updatedAt || 0) - (a.w.updatedAt || 0)) || (b.idx - a.idx));
    primary = active[0].w;
  } else {
    const nonSuperseded = workers
      .map((w, idx) => ({ w, idx }))
      .filter(entry => !isWorkerSuperseded(entry.w));
    if (nonSuperseded.length > 0) {
      nonSuperseded.sort((a, b) => ((b.w.updatedAt || 0) - (a.w.updatedAt || 0)) || (b.idx - a.idx));
      primary = nonSuperseded[0].w;
    }
  }
  const prior = workers
    .filter(w => w !== primary)
    .slice()
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  return { primary, prior };
}

function collectDeduplicatedDeliverables(workers, milestones, businessTask) {
  const seen = new Set();
  const out = [];
  const pushDeliverable = item => {
    const formatted = formatStructuredDeliverable(item);
    if (!formatted) return;
    if (seen.has(formatted.dedupKey)) return;
    seen.add(formatted.dedupKey);
    out.push(formatted);
  };
  for (const item of businessTask?.deliverables || []) {
    pushDeliverable(item);
  }
  for (const w of workers || []) {
    if (w.completion?.kind === 'completed') {
      for (const item of w.completion.deliveryReferences || []) pushDeliverable(item);
    }
    for (const hist of w.completionHistory || []) {
      for (const item of hist.deliveryReferences || []) pushDeliverable(item);
    }
  }
  for (const ms of milestones || []) {
    for (const item of ms.deliverables || []) pushDeliverable(item);
  }
  return out;
}

function deriveHeroNextStep(item, sup, primaryWorker, primaryPlan, workers) {
  if (!sup) return null;
  const biz = drawerTarget?.kind === 'business' ? drawerDetail?.businessTask : null;
  if (item?.inlineAction?.kind === 'decision' || sup.subStatus === 'decision') {
    return {
      label: '待你处理',
      text: '在上方选定方案并提交后，协调者将按你的决定自动推进。',
    };
  }
  if (sup.status === 'needs_decision') {
    return {
      label: '待你处理',
      text: '请先在上方处理当前审批或回答执行者提问。',
    };
  }
  if (sup.status === 'blocked') {
    if (sup.subStatus === 'declared_blocked' && biz?.statusNote) {
      return {
        label: '阻塞说明',
        text: biz.statusNote,
      };
    }
    const detail = sup.detail || primaryWorker?.operational?.stall?.detail || primaryWorker?.watchdog?.message;
    if (detail) {
      return {
        label: sup.tone === 'warn' ? '卡顿预警' : '异常阻塞',
        text: detail,
      };
    }
  }
  if (biz?.declaredStatus === 'waiting') {
    const waitingSummaryText = String(biz.waitingSummary || '').trim();
    const progressSummary = String(biz.summary || '').trim();
    const waitNote = String(biz.statusNote || '').trim();
    const pendingDeps = (biz.dependencies || []).filter(dep => dep.satisfiedAt === null);
    if (waitingSummaryText) {
      if (progressSummary && progressSummary !== waitingSummaryText) {
        return {
          label: '当前进展',
          text: progressSummary,
        };
      }
      if (waitNote && waitNote !== waitingSummaryText) {
        return {
          label: '等待补充',
          text: waitNote,
        };
      }
      if (pendingDeps.length > 0) {
        return {
          label: '等待前置',
          text: '等待任务：' + pendingDeps.map(dep => dep.title || dep.taskId).join('、'),
        };
      }
    } else {
      if (waitNote) {
        return {
          label: '等待说明',
          text: waitNote,
        };
      }
      if (pendingDeps.length > 0) {
        return {
          label: '等待前置',
          text: '等待任务：' + pendingDeps.map(dep => dep.title || dep.taskId).join('、'),
        };
      }
    }
  }
  if (primaryPlan && primaryPlan.totalCount > 0 && primaryPlan.currentStepTitle && !primaryPlan.isAllCompleted) {
    const stepNo = (primaryPlan.currentStepIndex ?? primaryPlan.completedCount) + 1;
    const stallNote = primaryPlan.stalled && primaryPlan.stallLabel ? '（' + primaryPlan.stallLabel + '）' : '';
    return {
      label: '正在执行',
      text: '步骤 ' + stepNo + '/' + primaryPlan.totalCount + '：' + primaryPlan.currentStepTitle + stallNote,
    };
  }
  if (sup.subStatus === 'awaiting_coordinator') {
    const hasIdleActive = (item?.idleActiveWorkerCount || 0) > 0
      || (Array.isArray(workers) && workers.some(w => w.completion?.kind !== 'completed' && w.lifecycle?.kind !== 'completed' && w.status !== 'running' && w.executionStatus !== 'running'));
    return {
      label: '等待推进',
      text: hasIdleActive
        ? '在用执行者已停下进入闲置，等待协调者核查续跑、继续派发或收口；如需手动结单可展开下方结单入口。'
        : '全部执行者已正式完工，等待协调者汇总、继续派发或关闭任务；如需手动结单可展开下方结单入口。',
    };
  }
  if (biz) {
    const allDelivered = workers.length > 0 && workers.every(w => w.completion?.kind === 'completed');
    if (biz.declaredStatus !== 'closed' && allDelivered) {
      return {
        label: '等待推进',
        text: '全部执行者已收口，等待协调者汇总、继续派发或关闭任务；如需手动结单可展开下方结单入口。',
      };
    }
  }
  return null;
}

function workerCleanTitle(w) {
  return (w && (w.displayTitle || w.title || w.id)) || '';
}

function workerShortBrief(w, plan) {
  let raw = '';
  if (w.completion?.kind === 'completed' && w.completion.summary) {
    raw = w.completion.summary;
  } else if (plan && plan.currentStepTitle && !plan.isAllCompleted) {
    raw = '当前步骤：' + plan.currentStepTitle;
  } else if (w.decisionSummary?.text) {
    raw = w.decisionSummary.text;
  } else if (w.operational?.stall?.detail) {
    raw = w.operational.stall.detail;
  } else if (w.waitingReason) {
    raw = w.waitingReason;
  }
  const clean = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!clean) return '暂无进展摘要';
  return clean.length > 120 ? clean.slice(0, 119) + '…' : clean;
}

function selectUnifiedTarget(targetKey, historyWorkerId, shouldFocusInput) {
  if (historyWorkerId !== undefined) {
    composerPinnedHistoryWorkerId = historyWorkerId;
  }
  composerSelectedTargetKey = targetKey || '';
  if (drawerTab !== 'overview') {
    drawerTab = 'overview';
    closeStream();
  }
  renderDrawer();
  if (shouldFocusInput) {
    const inp = $('drawer-composer-input');
    if (inp && typeof inp.focus === 'function') inp.focus();
  }
}

function openAskForPrimaryWorker() {
  const targets = drawerComposerTargets();
  const workerTarget = targets.find(t => t.kind === 'worker' && !t.isHistory) || targets[0];
  if (!workerTarget) return;
  selectUnifiedTarget(workerTarget.key, null, true);
}

function formatSystemDividerText(ms) {
  const badge = String(ms.badge || '').trim();
  const actor = String(ms.actorTitle || '').trim();
  const cleanText = String(ms.text || '').replace(/\s+/g, ' ').trim();
  let summary = badge || '状态记录';
  if (ms.kind === 'decision') {
    const prefix = actor ? actor + badge : badge;
    summary = cleanText ? prefix + '：' + cleanText : prefix;
  } else if (ms.kind === 'delivery') {
    summary = actor ? badge + ' · ' + actor : (cleanText ? badge + '：' + cleanText : badge);
  } else if (cleanText && cleanText !== badge) {
    summary = badge ? badge + '：' + cleanText : cleanText;
  }
  return summary.length > 76 ? summary.slice(0, 75) + '…' : summary;
}

function buildUnifiedStreamItems(currentTarget, workers, milestones, streamFilter) {
  const entries = [];
  let order = 0;

  const rawMsgs = currentTarget ? resolveDirectChatMessages(currentTarget) : [];
  const seenMsgIds = new Set();
  const chatMsgs = [];
  for (const m of rawMsgs) {
    if (!m) continue;
    const msgId = String(m.id || ('idx:' + order));
    if (seenMsgIds.has(msgId)) continue;
    seenMsgIds.add(msgId);
    const role = m.role === 'user' ? 'user' : 'assistant';
    chatMsgs.push({
      kind: 'message',
      id: 'msg:' + msgId,
      role,
      senderLabel: role === 'user' ? '我' : (currentTarget?.shortLabel || '执行者'),
      badge: '',
      text: String(m.text || ''),
      createdAt: m.createdAt ?? null,
      channel: m.channel || '',
      deliverables: [],
      status: m.status || '',
      _order: order++,
    });
  }

  if (currentTarget && currentTarget.kind === 'worker') {
    const targetWorker = (workers || []).find(w => w.id === currentTarget.actorId) || null;
    if (targetWorker && targetWorker.completion?.kind === 'completed') {
      const compSummary = String(targetWorker.completion.summary || '').trim();
      if (compSummary) {
        chatMsgs.push({
          kind: 'message',
          id: 'completion:' + targetWorker.id + ':' + (targetWorker.completion.at || 0),
          role: 'assistant',
          senderLabel: currentTarget.shortLabel,
          badge: '完工结论',
          text: compSummary,
          createdAt: targetWorker.completion.at || targetWorker.updatedAt || null,
          channel: 'completion',
          deliverables: targetWorker.completion.deliveryReferences || [],
          status: '',
          _order: order++,
        });
      }
    }
  }

  if (streamFilter !== 'chat_only') {
    const structuredKinds = new Set(['lifecycle', 'decision', 'delivery']);
    for (const ms of milestones || []) {
      if (!ms || !structuredKinds.has(ms.kind)) continue;
      entries.push({
        kind: 'system_event',
        id: 'sys:' + (ms.id || order),
        badge: ms.badge || '状态更新',
        tone: ms.tone || 'calm',
        summary: formatSystemDividerText(ms),
        fullText: String(ms.text || ''),
        createdAt: ms.createdAt ?? null,
        deliverables: ms.deliverables || [],
        _order: order++,
      });
    }
  }

  entries.push(...chatMsgs);
  entries.sort((a, b) => {
    const ta = a.createdAt ?? Infinity;
    const tb = b.createdAt ?? Infinity;
    if (ta !== tb) return ta - tb;
    if (a.kind !== b.kind) return a.kind === 'system_event' ? -1 : 1;
    return a._order - b._order;
  });
  return entries;
}

function findPendingActionBannerForDrawer() {
  const item = resolveDrawerSupervisoryItem();
  const act = item?.inlineAction || null;
  if (act?.kind === 'decision') {
    return { tone: 'warn', prefix: '待你拍板', title: act.title, btnLabel: '回到上方拍板 ↑' };
  }
  if (act?.kind === 'native_approval') {
    return { tone: 'warn', prefix: '待执行审批', title: act.actorTitle || item.title, btnLabel: '回到上方审批 ↑' };
  }
  if (act?.kind === 'native_question') {
    return { tone: 'warn', prefix: '等待回答', title: act.actorTitle || item.title, btnLabel: '回到上方答复 ↑' };
  }
  const openDec = (drawerDetail?.decisions || []).find(d => d.status === 'open');
  if (openDec) {
    return { tone: 'warn', prefix: '待你拍板', title: openDec.title, btnLabel: '回到上方拍板 ↑' };
  }
  return null;
}

function renderL2OverviewInto(body) {
  if (!body) return;
  const targets = drawerComposerTargets();
  const currentTarget = targets.find(t => t.key === composerSelectedTargetKey) || targets[0] || null;
  if (currentTarget) composerSelectedTargetKey = currentTarget.key;

  const scopeKey = 'stream:' + drawerTargetKey() + ':' + (currentTarget?.key || 'none') + ':' + unifiedStreamFilter;
  const followState = getScrollFollowState(scopeKey, true);
  const existingStream = findByIdInside(body, 'drawer-unified-stream');
  if (existingStream && existingStream.dataset.followKey === scopeKey) {
    if ((Number(existingStream.scrollHeight) || 0) > 0 && (Number(existingStream.clientHeight) || 0) > 0) {
      followState.savedScrollTop = Number(existingStream.scrollTop) || 0;
      followState.stickyBottom = isNearBottom(existingStream);
      if (followState.stickyBottom) followState.hasUnseenNew = false;
    }
  }

  const frag = document.createDocumentFragment();
  if (drawerError) {
    frag.append(node('div', 'form-feedback', drawerError));
  }
  if (drawerLoading && !drawerDetail) {
    frag.append(node('div', 'sec-card', '正在加载任务详情…'));
    body.replaceChildren(frag);
    return;
  }

  const item = resolveDrawerSupervisoryItem();
  const bizDetailCard = drawerTarget?.kind === 'business' ? (drawerDetail?.businessTask || null) : null;
  const workers = drawerTarget?.kind === 'business'
    ? (drawerDetail?.workers || [])
    : (drawerDetail?.task ? [drawerDetail.task] : []);
  const { primary: primaryWorker, prior: priorWorkers } = partitionDrawerWorkers(workers);
  const primaryPlan = primaryWorker ? effectiveActorPlan(primaryWorker) : null;
  const milestones = drawerDetail?.milestones || [];
  const deliverables = collectDeduplicatedDeliverables(workers, milestones, bizDetailCard);

  const sup = drawerTarget?.kind === 'business'
    ? (drawerDetail?.businessTask?.supervisory || item?.supervisory || null)
    : (drawerDetail?.task?.supervisory || item?.supervisory || null);
  const summary = drawerTarget?.kind === 'business'
    ? (drawerDetail?.businessTask?.decisionSummary || item?.decisionSummary || null)
    : (drawerDetail?.task?.decisionSummary || item?.decisionSummary || null);
  const updatedAt = drawerTarget?.kind === 'business'
    ? (drawerDetail?.businessTask?.updatedAt || item?.updatedAt || null)
    : (drawerDetail?.task?.updatedAt || item?.updatedAt || null);

  if (!focusChatMode) {
    const topWrap = node('div', 'overview-top');

    if (item && item.inlineAction) {
      const actionPanel = buildInlineActionPanel(item, true);
      if (actionPanel) topWrap.append(actionPanel);
    }

    const heroTone = (sup?.status === 'archived' && sup?.subStatus === 'delivered')
      ? 'ok'
      : (sup?.tone === 'warn' || sup?.tone === 'err' || sup?.tone === 'info')
        ? sup.tone
        : 'info';
    const overviewCard = node('section', 'hero-card overview-compact tone-' + heroTone);

    const heroTop = node('div', 'hero-top');
    const eyebrow = node('div', 'hero-eyebrow');
    eyebrow.append(node('span', 'dot ' + heroTone), node('span', '', '当前态势 · ' + (sup?.subLabel || '推进中')));
    heroTop.append(eyebrow);
    if (updatedAt) {
      heroTop.append(node('span', 'hero-updated tnum', '更新于 ' + formatRelativeTime(updatedAt)));
    }
    overviewCard.append(heroTop);

    overviewCard.append(node('div', 'hero-headline', summary?.text || sup?.detail || '正在自主推进，等待实质进展'));

    const nextStep = deriveHeroNextStep(item, sup, primaryWorker, primaryPlan, workers);
    if (nextStep) {
      const nextBox = node('div', 'hero-next');
      nextBox.append(node('span', 'hero-next-label', nextStep.label), node('span', '', nextStep.text));
      overviewCard.append(nextBox);
    }

    if (bizDetailCard) {
      const statusNoteText = String(bizDetailCard.statusNote || '').trim();
      const hasStructuredWaiting = bizDetailCard.declaredStatus === 'waiting' && Boolean(String(bizDetailCard.waitingSummary || '').trim());
      const heroText = String(summary?.text || '').trim();
      const showNoteLine = (bizDetailCard.declaredStatus === 'waiting' || bizDetailCard.declaredStatus === 'blocked')
        && statusNoteText
        && nextStep?.text !== statusNoteText
        && heroText !== statusNoteText;
      if (showNoteLine) {
        const noteStrip = node('div', 'overview-note-strip tone-' + (bizDetailCard.declaredStatus === 'blocked' ? 'err' : 'calm'));
        noteStrip.dataset.section = 'status-note';
        noteStrip.append(
          node('span', 'overview-note-label', bizDetailCard.declaredStatus === 'blocked' ? '阻塞说明' : (hasStructuredWaiting ? '等待补充' : '等待说明')),
          node('span', '', statusNoteText),
        );
        overviewCard.append(noteStrip);
      }

      const allDeps = bizDetailCard.dependencies || [];
      if (allDeps.length > 0) {
        const depStrip = node('div', 'overview-note-strip tone-calm');
        depStrip.dataset.section = 'dependencies';
        depStrip.append(node('span', 'overview-note-label', '前置依赖'));
        const chipList = node('div', 'dep-chip-list');
        for (const dep of allDeps) {
          const satisfied = dep.satisfiedAt !== null;
          const chip = node('button', 'dep-chip' + (satisfied ? ' satisfied' : ''));
          chip.type = 'button';
          chip.dataset.depTaskId = dep.taskId;
          chip.title = (dep.title || dep.taskId) + '（点击跳转查看该任务）';
          chip.append(
            node('span', 'dot ' + (satisfied ? 'ok' : 'warn')),
            node('span', 'dep-chip-title', dep.title || dep.taskId),
            node('span', 'dep-chip-tag', satisfied ? '已就绪 ✓' : '等待中'),
          );
          chip.addEventListener('click', () => {
            openDrawerTarget({ kind: 'business', businessTaskId: dep.taskId, itemId: 'biz:' + dep.taskId }, 'overview');
          });
          chipList.append(chip);
        }
        depStrip.append(chipList);
        overviewCard.append(depStrip);
      }

      const dependents = bizDetailCard.dependents || [];
      if (dependents.length > 0) {
        const downstreamStrip = node('div', 'overview-note-strip tone-calm');
        downstreamStrip.dataset.section = 'dependents';
        downstreamStrip.append(node('span', 'overview-note-label', '下游等待'));
        const chipList = node('div', 'dep-chip-list');
        for (const dep of dependents) {
          const chip = node('button', 'dep-chip');
          chip.type = 'button';
          chip.dataset.dependentTaskId = dep.taskId;
          chip.title = (dep.title || dep.taskId) + ' 正在等待本任务关闭（点击跳转）';
          chip.append(
            node('span', 'dot'),
            node('span', 'dep-chip-title', dep.title || dep.taskId),
            node('span', 'dep-chip-tag', '等待本任务'),
          );
          chip.addEventListener('click', () => {
            openDrawerTarget({ kind: 'business', businessTaskId: dep.taskId, itemId: 'biz:' + dep.taskId }, 'overview');
          });
          chipList.append(chip);
        }
        downstreamStrip.append(chipList);
        overviewCard.append(downstreamStrip);
      }

      const rawWatches = Array.isArray(bizDetailCard.watches) ? bizDetailCard.watches : [];
      const watches = rawWatches.map(summarizeWatchForUi).filter(Boolean);
      if (watches.length > 0) {
        const watchStrip = node('div', 'overview-note-strip tone-calm');
        watchStrip.dataset.section = 'external-watches';
        watchStrip.append(node('span', 'overview-note-label', '外部监听'));
        const chipList = node('div', 'dep-chip-list');
        for (const w of watches) {
          const safeUrl = safeHttpUrl(w.url);
          const chip = node(safeUrl ? 'a' : 'span', 'dep-chip watch-chip tone-' + w.tone);
          if (safeUrl) {
            chip.href = safeUrl;
            chip.target = '_blank';
            chip.rel = 'noopener noreferrer';
          }
          chip.dataset.watchRef = w.ref;
          chip.title = formatWatchTooltip(w);
          const dotClass = w.tone === 'calm' ? 'dot' : 'dot ' + w.tone;
          chip.append(
            node('span', dotClass),
            node('span', 'watch-chip-ref tnum', formatWatchKindPrefix(w.kind) + w.shortLabel),
          );
          if (w.title) {
            chip.append(node('span', 'dep-chip-title', w.title));
          }
          chip.append(node('span', 'dep-chip-tag', w.stateLabel));
          chipList.append(chip);
        }
        watchStrip.append(chipList);
        overviewCard.append(watchStrip);
      }
    }

    const structuredGoal = drawerTarget?.kind === 'business' && bizDetailCard?.goal
      ? bizDetailCard.goal.trim()
      : '';
    if (structuredGoal) {
      const det = node('details', 'disclosure compact');
      bindPersistentDetails(det, 'goal-raw:' + drawerTargetKey());
      det.append(node('summary', '', '查看任务目标与验收范围'), node('div', 'disclosure-box', structuredGoal));
      overviewCard.append(det);
    }

    if (deliverables.length > 0) {
      const delivStrip = node('div', 'overview-substrip');
      delivStrip.dataset.section = 'deliverables';
      const dh = node('div', 'overview-subhead');
      const dt = node('div', 'sec-title');
      dt.append(node('span', '', '关键交付物'), node('span', 'sec-count tnum', String(deliverables.length)));
      dh.append(dt, node('span', 'sec-hint', '外链可打开 · 分支与路径点击复制'));
      delivStrip.append(dh);

      const grid = node('div', 'artifact-grid');
      for (const refItem of deliverables) {
        grid.append(renderSemanticArtifactChip(refItem));
      }
      delivStrip.append(grid);
      overviewCard.append(delivStrip);
    }

    if (workers.length > 0 && (primaryWorker || priorWorkers.length > 0)) {
      const drawerKey = drawerTargetKey();
      const hasMultiple = Boolean(primaryWorker && priorWorkers.length > 0);
      const execStrip = node('div', 'overview-substrip');
      execStrip.dataset.section = 'execution';

      if (primaryWorker) {
        const wSup = primaryWorker.supervisory || fallbackActorSupervisory(primaryWorker);
        const isRunning = primaryWorker.status === 'running' || primaryWorker.executionStatus === 'running';
        const isActivePrimary = isWorkerActiveOrWaiting(primaryWorker);
        const hasLivePlan = Boolean(primaryPlan && primaryPlan.steps && primaryPlan.steps.length > 0);
        const showExpandedPlan = isActivePrimary && hasLivePlan;

        const cleanName = workerCleanTitle(primaryWorker);
        const bar = node('div', 'compact-exec-bar');
        bar.dataset.workerId = primaryWorker.id;
        bar.dataset.workerRole = 'primary';

        const barLeft = node('div', 'compact-exec-left');
        if (hasMultiple) {
          barLeft.append(node('span', 'current-owner-tag', '当前负责'));
        }
        const titleSpan = node('span', 'compact-exec-title', cleanName);
        titleSpan.title = cleanName;
        barLeft.append(titleSpan);

        const pillTone = isWorkerSuperseded(primaryWorker)
          ? 'superseded'
          : (wSup.status === 'archived' && wSup.subStatus === 'delivered' ? 'ok' : (wSup.tone || 'calm'));
        const stPill = node('span', 'pill ' + pillTone);
        stPill.append(node('span', 'dot ' + (pillTone === 'calm' || pillTone === 'superseded' ? '' : pillTone)), node('span', '', wSup.subLabel));
        barLeft.append(stPill);
        if (
          primaryWorker.completion?.kind !== 'completed'
          && !isRunning
          && wSup.status !== 'needs_decision'
          && wSup.status !== 'blocked'
        ) {
          barLeft.append(node('span', 'micro-tag idle', '闲置待续 / 待收口'));
        }

        const barRight = node('div', 'compact-exec-meta');
        if (primaryPlan && primaryPlan.totalCount > 0 && !showExpandedPlan) {
          const pct = Math.max(0, Math.min(100, Math.round((primaryPlan.completedCount / primaryPlan.totalCount) * 100)));
          const mp = node('span', 'mini-prog tnum');
          const mBar = node('span', 'mini-bar');
          const fill = node('span', 'mini-bar-fill ' + (primaryPlan.stalled ? 'warn' : pct === 100 ? 'done' : ''));
          fill.style.width = pct + '%';
          mBar.append(fill);
          mp.append(mBar, node('span', '', primaryPlan.completedCount + '/' + primaryPlan.totalCount + (pct === 100 ? ' ✓' : '')));
          barRight.append(mp);
        }
        const primaryNode = primaryWorker.execution
          ? primaryWorker.execution.node
          : (primaryWorker.threadNode || null);
        if (primaryWorker.execution || primaryNode || primaryWorker.threadBackend) {
          barRight.append(renderNodeBadge(
            primaryNode,
            primaryWorker.execution?.backend || primaryWorker.threadBackend,
            primaryWorker.execution || undefined,
          ));
        }
        const chip = renderModelEffortChip(primaryWorker.id, primaryWorker.execution, '当前执行者', true, isRunning);
        if (chip) barRight.append(chip);

        bar.append(barLeft, barRight);
        execStrip.append(bar);

        if (showExpandedPlan) {
          const planWrap = node('div', 'compact-exec-plan');
          planWrap.append(buildPlanStepsSection(primaryPlan, primaryWorker.operational?.stall || null));
          execStrip.append(planWrap);
        } else if (hasLivePlan) {
          const detailDet = node('details', 'disclosure compact');
          bindPersistentDetails(detailDet, 'worker-plan:' + primaryWorker.id);
          detailDet.append(node('summary', '', '查看结构化执行步骤'));
          const detBody = node('div', 'compact-exec-details');
          detBody.append(buildPlanStepsSection(primaryPlan, primaryWorker.operational?.stall || null));
          detailDet.append(detBody);
          execStrip.append(detailDet);
        }
      }

      if (priorWorkers.length > 0) {
        const histOpen = !primaryWorker || expandedPriorDrawers.has(drawerKey);
        const hBtn = node('button', 'history-toggle-btn');
        hBtn.type = 'button';
        hBtn.dataset.priorToggle = 'true';
        hBtn.addEventListener('click', () => {
          if (expandedPriorDrawers.has(drawerKey)) expandedPriorDrawers.delete(drawerKey);
          else expandedPriorDrawers.add(drawerKey);
          renderDrawer();
        });
        const hLeft = node('div', 'history-toggle-left');
        const previewText = priorWorkers.map(w => workerCleanTitle(w)).join('、');
        hLeft.append(
          node('span', '', (histOpen ? '▾' : '▸') + ' 此前执行记录 (' + priorWorkers.length + ')'),
          node('span', 'history-preview', previewText),
        );
        hBtn.append(hLeft, node('span', '', histOpen ? '收起历史' : '展开查看'));
        execStrip.append(hBtn);

        if (histOpen) {
          const hList = node('div', 'history-list');
          for (const pw of priorWorkers) {
            const superseded = isWorkerSuperseded(pw);
            const pSup = pw.supervisory || fallbackActorSupervisory(pw);
            const pPlan = effectiveActorPlan(pw);
            const pName = workerCleanTitle(pw);
            const pRow = node('div', 'prior-row' + (superseded ? ' is-superseded' : ''));
            pRow.dataset.workerId = pw.id;
            pRow.dataset.workerRole = superseded ? 'superseded' : 'prior';

            const pTop = node('div', 'prior-row-top');
            const pTitleWrap = node('div', 'round-title-wrap');
            pTitleWrap.append(node('span', 'round-index', superseded ? '已被替代' : '此前交接'));
            const pTitle = node('span', 'round-title', pName);
            pTitle.title = pName;
            pTitleWrap.append(pTitle);

            const pRight = node('div', 'round-right');
            const pTone = superseded
              ? 'superseded'
              : (pSup.status === 'archived' && pSup.subStatus === 'delivered' ? 'ok' : (pSup.tone || 'calm'));
            const pPill = node('span', 'pill ' + pTone);
            pPill.append(
              node('span', 'dot ' + (pTone === 'calm' || pTone === 'superseded' ? '' : pTone)),
              node('span', '', superseded ? '已被替代' : pSup.subLabel),
            );
            const askPriorBtn = node('button', 'round-ask-btn', '查看对话 / 追问');
            askPriorBtn.type = 'button';
            askPriorBtn.title = '切到该历史执行者会话核对细节或追问';
            askPriorBtn.addEventListener('click', () => selectUnifiedTarget('worker:' + pw.id, pw.id, true));
            const pNode = pw.execution ? pw.execution.node : (pw.threadNode || null);
            if (pw.execution?.placementStatus === 'unbound' || pNode) {
              pRight.append(renderNodeBadge(
                pNode,
                pw.execution?.backend || pw.threadBackend,
                pw.execution ? { ...pw.execution, compact: true } : undefined,
              ));
            }
            pRight.append(pPill, askPriorBtn);
            pTop.append(pTitleWrap, pRight);

            pRow.append(pTop, node('div', 'prior-row-brief', workerShortBrief(pw, pPlan)));
            hList.append(pRow);
          }
          execStrip.append(hList);
        }
      }

      overviewCard.append(execStrip);
    }

    if (drawerTarget?.kind === 'business' && drawerDetail?.businessTask) {
      const biz = drawerDetail.businessTask;
      const canWrite = isInteractive();
      const busy = inFlightActions.has('lifecycle:' + biz.id);
      const feishuBound = Boolean(
        drawerDetail?.coordinator?.chatId
        || (supView.coordinators || []).find(c => c.projectId === biz.projectId)?.feishuBound,
      );
      const draft = getManualArchiveDraft(biz, workers, feishuBound);
      const isClosed = biz.declaredStatus === 'closed';
      const stoppedActiveWorkers = workers.filter(
        w => w.completion?.kind !== 'completed' && w.status !== 'running' && w.executionStatus !== 'running',
      );
      const runningActiveWorkers = workers.filter(
        w => w.completion?.kind !== 'completed' && (w.status === 'running' || w.executionStatus === 'running'),
      );
      const openBizDecisions = (drawerDetail?.decisions || biz.openDecisions || []).filter(d => d.status === 'open');

      const det = node('details', 'disclosure manual-archive-disclosure');
      bindPersistentDetails(det, (isClosed ? 'manual-reopen:' : 'manual-archive:') + biz.id);
      det.append(node('summary', '', isClosed ? '重新打开此业务任务…' : '手动结单归档…'));

      const bodyBox = node('div', 'manual-archive-body');
      if (!isClosed) {
        bodyBox.append(node('div', 'manual-archive-note', '仅在你想提前或手动结单时使用；不会自动合入 PR 或关闭外部 Issue。'));
        if (runningActiveWorkers.length > 0) {
          bodyBox.append(node('div', 'manual-archive-note', '当前仍有 ' + runningActiveWorkers.length + ' 个执行者正在运行，需先等待完成或中断后才能结单。'));
        }
        if (!canWrite) {
          bodyBox.append(node('div', 'muted-note', '只读模式：不可执行手动结单操作。'));
        } else {
          bodyBox.append(node('label', 'fc-field-label', '结单结果'));
          const outcomeRow = node('div', 'manual-outcome-row');
          for (const opt of CLOSURE_OUTCOME_OPTIONS) {
            const selected = (draft.outcome || 'delivered') === opt.value;
            const oBtn = node('button', 'manual-outcome-btn' + (selected ? ' active' : ''), opt.label);
            oBtn.type = 'button';
            oBtn.dataset.closureOutcome = opt.value;
            oBtn.disabled = busy;
            oBtn.addEventListener('click', () => {
              draft.outcome = opt.value;
              draft.feedback = '';
              renderDrawer();
            });
            outcomeRow.append(oBtn);
          }
          bodyBox.append(outcomeRow);

          bodyBox.append(node('label', 'fc-field-label', '结单说明'));
          const summaryInput = node('textarea', 'fc-input');
          summaryInput.rows = 2;
          summaryInput.dataset.manualArchiveField = 'summary';
          summaryInput.placeholder = '输入结单说明（必填，将记入业务任务账本）…';
          summaryInput.value = draft.summary || '';
          summaryInput.disabled = busy;
          summaryInput.addEventListener('input', () => { draft.summary = summaryInput.value; });
          bodyBox.append(summaryInput);

          if (stoppedActiveWorkers.length > 0) {
            const autoFinLabel = node('label', 'inline-check');
            const autoFinChk = node('input', '');
            autoFinChk.type = 'checkbox';
            autoFinChk.dataset.manualArchiveField = 'autoFinishWorkers';
            autoFinChk.checked = Boolean(draft.autoFinishWorkers);
            autoFinChk.disabled = busy;
            autoFinChk.addEventListener('change', () => {
              draft.autoFinishWorkers = Boolean(autoFinChk.checked);
            });
            autoFinLabel.append(autoFinChk, node('span', '', '随单收口已停下执行者 (' + stoppedActiveWorkers.length + ')'));
            bodyBox.append(autoFinLabel);
          }

          if (openBizDecisions.length > 0) {
            bodyBox.append(node('label', 'fc-field-label', '一并作废未决决策理由（存在 ' + openBizDecisions.length + ' 项待拍板）'));
            const dismissInput = node('input', 'fc-input');
            dismissInput.type = 'text';
            dismissInput.dataset.manualArchiveField = 'dismissOpenDecisionsReason';
            dismissInput.placeholder = '填写作废理由以随单关闭未决待拍板…';
            dismissInput.value = draft.dismissOpenDecisionsReason || '';
            dismissInput.disabled = busy;
            dismissInput.addEventListener('input', () => { draft.dismissOpenDecisionsReason = dismissInput.value; });
            bodyBox.append(dismissInput);
          }

          if (feishuBound) {
            const chkLabel = node('label', 'inline-check');
            const chk = node('input', '');
            chk.type = 'checkbox';
            chk.checked = Boolean(draft.mirrorToFeishu);
            chk.disabled = busy;
            chk.addEventListener('change', () => { draft.mirrorToFeishu = Boolean(chk.checked); });
            chkLabel.append(chk, node('span', '', '同步结单结论到飞书项目群'));
            bodyBox.append(chkLabel);
          }

          if (draft.feedback) {
            bodyBox.append(node('div', 'form-feedback ' + (draft.feedbackTone || ''), draft.feedback));
          }

          const actionsRow = node('div', 'btn-row');
          const closeBtn = node('button', 'btn-cta', busy ? '结单中…' : ('确认结单（' + closureOutcomeLabelText(draft.outcome || 'delivered') + '）'));
          closeBtn.type = 'button';
          closeBtn.dataset.manualArchiveSubmit = 'close';
          closeBtn.disabled = busy;
          closeBtn.addEventListener('click', () => void submitManualBusinessLifecycle(biz, 'close', feishuBound));
          actionsRow.append(closeBtn);
          bodyBox.append(actionsRow);
        }
      } else {
        const curOutcomeLabel = closureOutcomeLabelText(biz.closureOutcome || 'delivered');
        bodyBox.append(node('div', 'manual-archive-note', '当前已结单（' + curOutcomeLabel + '）。重新打开后，该业务任务将恢复为开放状态，可继续由协调者跟进或派发。'));
        if (!canWrite) {
          bodyBox.append(node('div', 'muted-note', '只读模式：不可重新打开此业务任务。'));
        } else {
          const reopenInput = node('input', 'fc-input');
          reopenInput.type = 'text';
          reopenInput.dataset.manualArchiveField = 'reopen';
          reopenInput.placeholder = '可选：填写重新打开原因…';
          reopenInput.value = draft.reopenSummary || '';
          reopenInput.disabled = busy;
          reopenInput.addEventListener('input', () => { draft.reopenSummary = reopenInput.value; });
          bodyBox.append(reopenInput);

          if (feishuBound) {
            const chkLabel = node('label', 'inline-check');
            const chk = node('input', '');
            chk.type = 'checkbox';
            chk.checked = Boolean(draft.mirrorToFeishu);
            chk.disabled = busy;
            chk.addEventListener('change', () => { draft.mirrorToFeishu = Boolean(chk.checked); });
            chkLabel.append(chk, node('span', '', '同步状态变更到飞书项目群'));
            bodyBox.append(chkLabel);
          }

          if (draft.feedback) {
            bodyBox.append(node('div', 'form-feedback ' + (draft.feedbackTone || ''), draft.feedback));
          }

          const actionsRow = node('div', 'btn-row');
          const reopenBtn = node('button', 'btn-cta', busy ? '重新打开中…' : '重新打开');
          reopenBtn.type = 'button';
          reopenBtn.dataset.manualArchiveSubmit = 'reopen';
          reopenBtn.disabled = busy;
          reopenBtn.addEventListener('click', () => void submitManualBusinessLifecycle(biz, 'reopen', feishuBound));
          actionsRow.append(reopenBtn);
          bodyBox.append(actionsRow);
        }
      }

      det.append(bodyBox);
      overviewCard.append(det);
    }

    topWrap.append(overviewCard);
    frag.append(topWrap);
  }

  const streamItems = buildUnifiedStreamItems(currentTarget, workers, milestones, unifiedStreamFilter);
  const isFirstOrSwitched = !followState.initialized || (lastRenderedStreamScope !== '' && lastRenderedStreamScope !== scopeKey);
  if (!isFirstOrSwitched && streamItems.length > followState.lastCount && !followState.stickyBottom && !forceUnifiedScrollBottom) {
    followState.hasUnseenNew = true;
  }

  const chatCard = node('section', 'sec-card unified-chat-card' + (focusChatMode ? ' is-focused' : ''));
  chatCard.dataset.section = 'unified-stream';

  if (focusChatMode) {
    const pendingBanner = findPendingActionBannerForDrawer();
    if (pendingBanner) {
      const strip = node('div', 'focus-action-banner tone-' + pendingBanner.tone);
      strip.id = 'drawer-focus-action-banner';
      strip.append(node('span', 'focus-action-text', pendingBanner.prefix + '：' + pendingBanner.title));
      const backBtn = node('button', 'btn-ghost', pendingBanner.btnLabel);
      backBtn.type = 'button';
      backBtn.addEventListener('click', () => {
        focusChatMode = false;
        renderDrawer();
        if (typeof body.scrollTo === 'function') body.scrollTo({ top: 0 });
        else body.scrollTop = 0;
      });
      strip.append(backBtn);
      chatCard.append(strip);
    }
  }

  const chatHead = node('div', 'unified-chat-head');
  const headLeft = node('div', 'unified-chat-title-row');
  headLeft.append(node('span', 'sec-title', '进展与对话'));
  if (targets.length > 0) {
    const tRow = node('div', 'ask-target-row');
    for (const t of targets) {
      const isActive = currentTarget && t.key === currentTarget.key;
      const chip = node('button', 'ask-target-chip' + (isActive ? ' active' : '') + (t.isHistory ? ' history-chip' : ''));
      chip.type = 'button';
      chip.dataset.targetKey = t.key;
      chip.title = t.fullLabel;
      chip.append(node('span', '', t.shortLabel));
      if (t.isHistory) {
        const dismiss = node('span', 'ask-chip-dismiss', '×');
        dismiss.dataset.dismissHistory = t.actorId || '';
        dismiss.title = '移除临时历史对象';
        dismiss.addEventListener('click', ev => {
          if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation();
          composerPinnedHistoryWorkerId = null;
          if (composerSelectedTargetKey === t.key) {
            const fallback = targets.find(x => !x.isHistory);
            composerSelectedTargetKey = fallback ? fallback.key : '';
          }
          renderDrawer();
        });
        chip.append(dismiss);
      }
      chip.addEventListener('click', () => {
        if (composerSelectedTargetKey === t.key) return;
        composerSelectedTargetKey = t.key;
        renderDrawer();
      });
      tRow.append(chip);
    }
    headLeft.append(tRow);
  }

  const headRight = node('div', 'unified-chat-tools');
  const filterWrap = node('div', 'filter-pills');
  for (const fd of [{ key: 'all', label: '全部' }, { key: 'chat_only', label: '仅对话' }]) {
    const fb = node('button', 'f-pill' + (unifiedStreamFilter === fd.key ? ' active' : ''), fd.label);
    fb.type = 'button';
    fb.dataset.streamFilter = fd.key;
    fb.addEventListener('click', () => {
      if (unifiedStreamFilter === fd.key) return;
      unifiedStreamFilter = fd.key;
      renderDrawer();
    });
    filterWrap.append(fb);
  }
  const focusBtn = node('button', 'btn-ghost compact-tool-btn', focusChatMode ? '⤡ 退出专注' : '⤢ 专注对话');
  focusBtn.id = 'drawer-focus-chat-toggle';
  focusBtn.type = 'button';
  focusBtn.title = focusChatMode ? '退出专注，恢复顶部概览与任务操作卡' : '隐藏顶部概览，全高沉浸阅读进展与对话';
  focusBtn.addEventListener('click', () => {
    focusChatMode = !focusChatMode;
    renderDrawer();
  });
  const l3Link = node('button', 'link-subtle-btn', '排障日志 →');
  l3Link.id = 'drawer-to-l3-link';
  l3Link.type = 'button';
  l3Link.addEventListener('click', () => {
    focusChatMode = false;
    drawerTab = 'diagnostics';
    renderDrawer();
    connectL3Stream();
  });
  headRight.append(filterWrap, focusBtn, l3Link);
  chatHead.append(headLeft, headRight);
  chatCard.append(chatHead);

  const streamWrap = node('div', 'unified-stream-wrap');
  const streamEl = node('div', 'unified-stream');
  streamEl.id = 'drawer-unified-stream';
  streamEl.dataset.followKey = scopeKey;

  if (streamItems.length === 0) {
    const emptyMsg = unifiedStreamFilter === 'chat_only'
      ? '暂无与「' + (currentTarget?.shortLabel || '当前对象') + '」的对话记录，直接在下方输入即可提问或下达指令。'
      : '暂无进展或对话记录，直接在下方输入即可追问执行者或给项目协调者发指令。';
    streamEl.append(node('div', 'qa-empty', emptyMsg));
  } else {
    for (const entry of streamItems) {
      if (entry.kind === 'system_event') {
        const divRow = node('div', 'stream-divider tone-' + (entry.tone || 'calm'));
        divRow.dataset.streamKind = 'system_event';
        const pill = node('span', 'stream-divider-pill');
        pill.title = entry.fullText || entry.summary;
        const clock = formatClockHM(entry.createdAt);
        pill.append(
          node('span', 'stream-divider-dot ' + (entry.tone || 'calm')),
          node('span', 'tnum stream-divider-time', clock),
          node('span', 'stream-divider-text', entry.summary),
        );
        divRow.append(pill);
        streamEl.append(divRow);
      } else {
        const isMe = entry.role === 'user';
        const msgEl = node('div', 'qa-msg ' + (isMe ? 'me' : 'bot'));
        msgEl.dataset.streamKind = 'message';
        const mh = node('div', 'qa-msg-head');
        const whoWrap = node('div', 'qa-who-wrap');
        whoWrap.append(node('span', 'qa-who', entry.senderLabel));
        if (entry.badge) {
          whoWrap.append(node('span', 'pill ok qa-msg-badge', entry.badge));
        }
        mh.append(whoWrap, node('span', 'tnum', formatClockHM(entry.createdAt)));
        if (isMe) {
          msgEl.append(mh, node('div', 'qa-msg-body', entry.text || ''));
        } else {
          const mdBody = node('div', 'qa-msg-body md-body');
          mdBody.append(renderSafeMarkdown(entry.text || ''));
          if (entry.deliverables && entry.deliverables.length > 0) {
            const seenR = new Set();
            const rGrid = node('div', 'artifact-grid qa-msg-refs');
            for (const item of entry.deliverables) {
              const formatted = formatStructuredDeliverable(item);
              if (!formatted) continue;
              if (seenR.has(formatted.dedupKey)) continue;
              seenR.add(formatted.dedupKey);
              rGrid.append(renderSemanticArtifactChip(formatted));
            }
            if (rGrid.childNodes.length > 0) mdBody.append(rGrid);
          }
          msgEl.append(mh, mdBody);
        }
        streamEl.append(msgEl);
      }
    }
  }

  const newReplyBtn = node('button', 'ask-new-reply-pill', '↓ 查看新回复');
  newReplyBtn.id = 'drawer-unified-new-reply-btn';
  newReplyBtn.type = 'button';
  newReplyBtn.hidden = !(followState.hasUnseenNew && !followState.stickyBottom && !isFirstOrSwitched && !forceUnifiedScrollBottom);
  newReplyBtn.addEventListener('click', () => {
    const bottom = Number(streamEl.scrollHeight) || 0;
    if (typeof streamEl.scrollTo === 'function') {
      streamEl.scrollTo({ top: bottom, behavior: 'smooth' });
    } else {
      streamEl.scrollTop = bottom;
    }
    followState.stickyBottom = true;
    followState.hasUnseenNew = false;
    followState.savedScrollTop = bottom;
    newReplyBtn.hidden = true;
  });

  streamEl.addEventListener('scroll', () => {
    followState.savedScrollTop = Number(streamEl.scrollTop) || 0;
    followState.stickyBottom = isNearBottom(streamEl);
    if (followState.stickyBottom) {
      followState.hasUnseenNew = false;
      newReplyBtn.hidden = true;
    }
  });

  streamWrap.append(streamEl, newReplyBtn);
  chatCard.append(streamWrap);
  frag.append(chatCard);

  body.replaceChildren(frag);

  const shouldScrollBottom = isFirstOrSwitched || forceUnifiedScrollBottom || followState.stickyBottom;
  if (shouldScrollBottom) {
    const bottom = Number(streamEl.scrollHeight) || 0;
    if (typeof streamEl.scrollTo === 'function') {
      streamEl.scrollTo({ top: bottom });
    } else {
      streamEl.scrollTop = bottom;
    }
    followState.stickyBottom = true;
    followState.hasUnseenNew = false;
    followState.savedScrollTop = Number(streamEl.scrollTop) || bottom;
    newReplyBtn.hidden = true;
  } else {
    streamEl.scrollTop = followState.savedScrollTop;
  }
  followState.lastCount = streamItems.length;
  followState.initialized = true;
  forceUnifiedScrollBottom = false;
  lastRenderedStreamScope = scopeKey;
}

function renderL3BodyInto(body) {
  if (!body) return;
  const prevBodyTop = Number(body.scrollTop) || 0;
  const l3Key = 'l3:' + drawerTargetKey() + ':' + l3Scope;
  const l3State = getScrollFollowState(l3Key, l3FollowBottom);
  const existingStream = findByIdInside(body, 'l3-stream-box');
  if (existingStream && existingStream.dataset.followKey === l3Key) {
    l3State.savedScrollTop = Number(existingStream.scrollTop) || 0;
    if ((Number(existingStream.scrollHeight) || 0) > 0 && (Number(existingStream.clientHeight) || 0) > 0) {
      l3State.stickyBottom = isNearBottom(existingStream);
    }
  }

  const frag = document.createDocumentFragment();
  if (drawerError) frag.append(node('div', 'form-feedback', drawerError));

  // L3 Controls Bar
  const bar = node('div', 'l3-bar');
  const left = node('div', 'btn-row');
  if (drawerTarget?.kind === 'business' && (drawerDetail?.workers || []).length > 0) {
    const tabs = node('div', 'seg-tabs');
    const addScope = (key, label) => {
      const b = node('button', 'seg-tab' + (l3Scope === key ? ' active' : ''), label);
      b.type = 'button';
      b.addEventListener('click', () => { l3Scope = key; renderL3BodyInto(body); });
      tabs.append(b);
    };
    addScope('all', '全部 (' + l3Events.length + ')');
    for (const w of drawerDetail.workers) {
      addScope(w.id, workerCleanTitle(w).slice(0, 16));
    }
    left.append(tabs);
  }
  const streamPill = node('span', 'pill ' + (streamState === 'live' ? 'ok' : 'calm'), streamState === 'live' ? '● SSE 实时流已连接' : '○ SSE 连接中');
  streamPill.id = 'l3-stream-pill';
  left.append(streamPill);

  const right = node('div', 'btn-row');
  const toolsBtn = node('button', 'btn-ghost', l3ExpandTools ? '收起工具组' : '展开全部工具');
  toolsBtn.type = 'button';
  toolsBtn.addEventListener('click', () => {
    l3ExpandTools = !l3ExpandTools;
    openToolGroups.clear();
    closedToolGroups.clear();
    renderL3BodyInto(body);
  });
  const followBtn = node('button', 'btn-ghost', l3FollowBottom ? '● 粘底跟随：开' : '○ 粘底跟随：关');
  followBtn.type = 'button';
  followBtn.addEventListener('click', () => {
    l3FollowBottom = !l3FollowBottom;
    if (l3FollowBottom) l3State.stickyBottom = true;
    renderL3BodyInto(body);
  });
  right.append(toolsBtn, followBtn);
  bar.append(left, right);
  frag.append(bar);

  const split = node('div', 'l3-split');

  // Left: Execution Timeline with Collapsed Tool Groups + Reverse Cursor Pagination
  const streamSec = node('section', 'sec-card');
  const sHead = node('div', 'sec-card-title');
  const scopedEvents = l3Scope === 'all' ? l3Events : l3Events.filter(ev => ev.actorId === l3Scope);
  sHead.append(node('span', '', '实时事件流与工具明细 (' + scopedEvents.length + ')'));
  if (l3HasMore) {
    const olderBtn = node('button', 'btn-ghost', l3LoadingOlder ? '加载中…' : '↑ 加载更早历史');
    olderBtn.type = 'button';
    olderBtn.disabled = l3LoadingOlder;
    olderBtn.addEventListener('click', () => void loadOlderL3History());
    sHead.append(olderBtn);
  }
  streamSec.append(sHead);
  if (l3HistoryError) streamSec.append(node('div', 'form-feedback', l3HistoryError));

  const streamBox = node('div', 'l3-stream');
  streamBox.id = 'l3-stream-box';
  streamBox.dataset.followKey = l3Key;
  streamBox.addEventListener('scroll', () => {
    l3State.savedScrollTop = Number(streamBox.scrollTop) || 0;
    l3State.stickyBottom = isNearBottom(streamBox);
    if (l3State.stickyBottom) l3State.hasUnseenNew = false;
  });
  if (scopedEvents.length === 0) {
    streamBox.append(node('div', 'muted-note', '暂无执行过程事件。'));
  } else {
    let i = 0;
    while (i < scopedEvents.length) {
      const ev = scopedEvents[i];
      if (ev.type === 'TOOL_CALL') {
        const group = [];
        const startId = ev.id;
        while (i < scopedEvents.length && scopedEvents[i].type === 'TOOL_CALL') {
          group.push(scopedEvents[i]);
          i++;
        }
        const details = node('details', 'tool-group');
        const isOpen = openToolGroups.has(startId) || (l3ExpandTools && !closedToolGroups.has(startId));
        details.open = isOpen;
        const preview = group[0].label + (group[0].text ? ' · ' + group[0].text.slice(0, 60) : '');
        details.append(node('summary', '', '工具调用组 (' + group.length + ' 次) — ' + preview));
        let mounted = false;
        const mountItems = () => {
          if (mounted) return;
          mounted = true;
          const gBody = node('div', 'tool-group-body');
          for (const item of group) {
            gBody.append(node('div', 'tool-item', '[' + formatClock(item.createdAt) + '] ' + item.label + (item.text ? ' · ' + item.text : '')));
          }
          details.append(gBody);
        };
        if (isOpen) mountItems();
        details.addEventListener('toggle', () => {
          if (details.open) {
            openToolGroups.add(startId);
            closedToolGroups.delete(startId);
            mountItems();
          } else {
            openToolGroups.delete(startId);
            closedToolGroups.add(startId);
          }
        });
        streamBox.append(details);
        continue;
      }
      const evEl = node('div', 'l3-event' + (ev.type === 'BLOCKER' ? ' blocker' : ev.type === 'WAITING' ? ' waiting' : ''));
      const eHead = node('div', 'l3-event-head');
      eHead.append(node('span', '', ev.label + (ev.actorTitle ? ' · ' + ev.actorTitle : '')));
      eHead.append(node('span', 'tnum', formatClock(ev.createdAt)));
      evEl.append(eHead);
      evEl.append(node('div', 'l3-event-text', ev.text));
      streamBox.append(evEl);
      i++;
    }
  }
  streamSec.append(streamBox);

  // Right: Delivery Audit, Watchdog Details, Technical Metadata & Actor Controls
  const diagCol = node('div', 'ip-col');
  const audit = drawerDetail?.deliveryAudit;
  const auditCard = node('section', 'sec-card');
  auditCard.append(node('div', 'sec-card-title', '投递审计与屏障状态'));
  const dl = node('div', 'dl-grid tnum');
  const addDl = (k, v) => { dl.append(node('span', 'dl-k', k), node('span', 'dl-v mono', v)); };
  addDl('未确认屏障', String(audit?.uncertainBarrierCount ?? 0));
  addDl('投递失败', String(audit?.failedCount ?? 0));
  addDl('无群静默过滤', String(audit?.filteredNoGroupCount ?? 0));
  addDl('过期/旧群绑定', String(audit?.retiredBindingCount ?? 0));
  addDl('已释放屏障', String(audit?.releasedBarrierCount ?? 0));
  auditCard.append(dl);
  for (const row of (audit?.items || []).slice(0, 8)) {
    const aEl = node('div', 'audit-item');
    const aHead = node('div', 'audit-head');
    aHead.append(node('span', 'pill ' + (row.disposition === 'uncertain_barrier' || row.disposition === 'failed' ? 'err' : 'calm'), DISPOSITION_LABELS[row.disposition] || row.disposition));
    aHead.append(node('span', 'muted-note tnum', formatClock(row.createdAt)));
    aEl.append(aHead);
    if (row.reason) aEl.append(node('div', 'muted-note', row.reason));
    aEl.append(node('div', 'audit-preview', row.textPreview));
    auditCard.append(aEl);
  }
  diagCol.append(auditCard);

  const actors = drawerTarget?.kind === 'business'
    ? (drawerDetail?.workers || [])
    : (drawerDetail?.task ? [drawerDetail.task] : []);
  for (const act of actors) {
    const metaCard = node('section', 'sec-card');
    metaCard.append(node('div', 'sec-card-title', '运行态与手工控制 · ' + workerCleanTitle(act).slice(0, 22)));
    const mdl = node('div', 'dl-grid');
    const addM = (k, v) => { mdl.append(node('span', 'dl-k', k), node('span', 'dl-v mono', v)); };
    addM('Actor ID', act.id);
    addM('状态', act.status + ' / ' + act.executionStatus);
    addM('Thread / Turn', (act.threadId || '-') + ' / ' + (act.turnId || '-'));
    const actIsUnbound = act.execution?.placementStatus === 'unbound'
      || (act.role === 'worker' && (act.execution ? act.execution.node == null : !act.threadNode));
    const actNodeDisplay = actIsUnbound
      ? formatPlacementLabel(act.execution, act.threadNode, false)
      : (act.execution?.node || act.threadNode || 'local');
    addM('后端 / 节点', (act.execution?.backend || act.threadBackend || '-') + ' @ ' + actNodeDisplay);
    if (actIsUnbound && Array.isArray(act.execution?.candidateNodes) && act.execution.candidateNodes.length > 0) {
      const prioLabel = act.execution?.queuePriority ? ' · ' + (QUEUE_PRIORITY_LABELS[act.execution.queuePriority] || act.execution.queuePriority) : '';
      addM('候选节点池', act.execution.candidateNodes.join(' → ') + prioLabel);
    }
    if (act.watchdog) {
      addM('看门狗', act.watchdog.level + ' · ' + act.watchdog.message);
    }
    metaCard.append(mdl);

    const canWrite = isInteractive();
    const ctrlRow = node('div', 'btn-row');
    const item = resolveDrawerSupervisoryItem();
    if ((act.uncertainBarrierCount || 0) > 0) {
      const b = node('button', 'btn-cta', '释放屏障');
      b.type = 'button';
      b.disabled = !canWrite;
      b.addEventListener('click', () => void submitControlAction(item, act.id, 'release_uncertain'));
      ctrlRow.append(b);
    }
    if (act.status === 'running' || act.executionStatus === 'running') {
      const bi = node('button', 'btn-ghost danger', '中断本轮');
      bi.type = 'button';
      bi.disabled = !canWrite;
      bi.addEventListener('click', () => void submitControlAction(item, act.id, 'interrupt', 'L3 排障手动中断'));
      const bp = node('button', 'btn-ghost', '暂停');
      bp.type = 'button';
      bp.disabled = !canWrite;
      bp.addEventListener('click', () => void submitControlAction(item, act.id, 'pause', 'L3 排障手动暂停'));
      ctrlRow.append(bi, bp);
    } else if (act.status === 'paused' || act.status === 'failed') {
      const br = node('button', 'btn-cta', '恢复执行');
      br.type = 'button';
      br.disabled = !canWrite;
      br.addEventListener('click', () => void submitControlAction(item, act.id, 'resume'));
      ctrlRow.append(br);
    }
    if (ctrlRow.childNodes.length > 0) metaCard.append(ctrlRow);
    diagCol.append(metaCard);
  }

  split.append(streamSec, diagCol);
  frag.append(split);
  body.replaceChildren(frag);
  if (prevBodyTop > 0) body.scrollTop = prevBodyTop;
  if (l3FollowBottom && l3State.stickyBottom) {
    const bottom = Number(streamBox.scrollHeight) || 0;
    if (typeof streamBox.scrollTo === 'function') streamBox.scrollTo({ top: bottom });
    else streamBox.scrollTop = bottom;
    l3State.savedScrollTop = Number(streamBox.scrollTop) || bottom;
  } else if (l3State.savedScrollTop > 0) {
    streamBox.scrollTop = l3State.savedScrollTop;
  }
  l3State.lastCount = scopedEvents.length;
  l3State.initialized = true;
  lastDrawerBodySig = computeDrawerBodySig(resolveDrawerSupervisoryItem());
}

function drawerComposerTargets() {
  const targets = [];
  if (!drawerTarget) return targets;
  if (drawerTarget.kind === 'business') {
    const biz = drawerDetail?.businessTask || snapshotIndex.businessById.get(drawerTarget.businessTaskId);
    if (biz) {
      const workers = drawerDetail?.workers || biz.workers || [];
      const { primary, prior } = partitionDrawerWorkers(workers);
      if (primary) {
        const primaryName = workerCleanTitle(primary);
        targets.push({
          key: 'worker:' + primary.id,
          kind: 'worker',
          actorId: primary.id,
          isHistory: false,
          isRunning: primary.status === 'running' || primary.executionStatus === 'running',
          execution: primary.execution || null,
          shortLabel: '当前执行者',
          fullLabel: '当前执行者（' + primaryName + '）',
          defaultMirror: false,
        });
      }
      const coordActorId = drawerDetail?.coordinator?.id || biz.owner?.taskId || snapshotIndex.projectById.get(biz.projectId)?.coordinatorTaskId || '';
      const coordCard = drawerDetail?.coordinator || (coordActorId ? snapshotIndex.taskById.get(coordActorId) : null);
      targets.push({
        key: 'coord:' + biz.projectId + ':' + biz.id,
        kind: 'coordinator',
        projectId: biz.projectId,
        businessTaskId: biz.id,
        actorId: coordActorId,
        isHistory: false,
        isRunning: Boolean(coordCard && (coordCard.status === 'running' || coordCard.executionStatus === 'running')),
        execution: coordCard?.execution || null,
        shortLabel: '项目协调者',
        fullLabel: biz.owner?.title || formatProjectCoordinatorLabel(biz.project?.name) || '项目协调者',
        defaultMirror: true,
      });
      if (composerPinnedHistoryWorkerId) {
        const hist = prior.find(w => w.id === composerPinnedHistoryWorkerId);
        if (hist) {
          const histName = workerCleanTitle(hist);
          targets.push({
            key: 'worker:' + hist.id,
            kind: 'worker',
            actorId: hist.id,
            isHistory: true,
            isRunning: hist.status === 'running' || hist.executionStatus === 'running',
            execution: hist.execution || null,
            shortLabel: '历史 · ' + (histName.length > 10 ? histName.slice(0, 10) + '…' : histName),
            fullLabel: '此前执行者（' + histName + '）',
            defaultMirror: false,
          });
        }
      }
    }
  } else {
    const task = drawerDetail?.task || snapshotIndex.taskById.get(drawerTarget.taskId);
    if (task) {
      if (task.role === 'coordinator' && task.projectId) {
        targets.push({
          key: 'coord:' + task.projectId + ':project',
          kind: 'coordinator',
          projectId: task.projectId,
          businessTaskId: null,
          actorId: task.id,
          isHistory: false,
          isRunning: task.status === 'running' || task.executionStatus === 'running',
          execution: task.execution || null,
          shortLabel: '项目协调者',
          fullLabel: workerCleanTitle(task) || '项目协调者',
          defaultMirror: true,
        });
      } else {
        const taskName = workerCleanTitle(task);
        targets.push({
          key: 'worker:' + task.id,
          kind: 'worker',
          actorId: task.id,
          isHistory: false,
          isRunning: task.status === 'running' || task.executionStatus === 'running',
          execution: task.execution || null,
          shortLabel: '当前执行者',
          fullLabel: '当前执行者（' + taskName + '）',
          defaultMirror: false,
        });
        if (task.projectId) {
          const coordId = snapshotIndex.projectById.get(task.projectId)?.coordinatorTaskId || '';
          const coordCard = coordId ? snapshotIndex.taskById.get(coordId) : null;
          targets.push({
            key: 'coord:' + task.projectId + ':project',
            kind: 'coordinator',
            projectId: task.projectId,
            businessTaskId: null,
            actorId: coordId,
            isHistory: false,
            isRunning: Boolean(coordCard && (coordCard.status === 'running' || coordCard.executionStatus === 'running')),
            execution: coordCard?.execution || null,
            shortLabel: '项目协调者',
            fullLabel: coordCard?.displayTitle || coordCard?.title || '项目协调者',
            defaultMirror: true,
          });
        }
      }
    }
  }
  return targets;
}

function getComposerState(target) {
  let st = composerStates.get(target.key);
  if (!st) {
    st = {
      text: '',
      mirrorToFeishu: Boolean(target.defaultMirror),
      interruptCurrentTurn: false,
      feedback: '',
      feedbackTone: '',
      sending: false,
    };
    composerStates.set(target.key, st);
  }
  return st;
}

function resolveDirectChatMessages(target) {
  let serverMsgs = [];
  if (drawerTarget?.kind === 'business') {
    if (target.actorId && drawerDetail?.directChats && Array.isArray(drawerDetail.directChats[target.actorId])) {
      serverMsgs = drawerDetail.directChats[target.actorId];
    }
  } else if (drawerTarget?.kind === 'actor') {
    if (target.actorId === drawerTarget.taskId && Array.isArray(drawerDetail?.directChat)) {
      serverMsgs = drawerDetail.directChat;
    }
  }
  const optList = optimisticDirectMessages.get(target.key) || [];
  if (optList.length === 0) return serverMsgs;
  const serverUserTexts = new Set(serverMsgs.filter(m => m.role === 'user').map(m => String(m.text || '').trim()));
  const pending = optList.filter(m => !serverUserTexts.has(String(m.text || '').trim()));
  if (pending.length !== optList.length) {
    if (pending.length === 0) optimisticDirectMessages.delete(target.key);
    else optimisticDirectMessages.set(target.key, pending);
  }
  return [...serverMsgs, ...pending];
}

async function submitDrawerComposer(target) {
  const st = getComposerState(target);
  const text = (st.text || '').trim();
  if (!text || st.sending) return;
  st.sending = true;
  st.feedback = '';
  const optimisticMsg = { id: 'opt:' + Date.now(), role: 'user', text, createdAt: Date.now(), channel: 'dashboard', status: 'sending' };
  const existingOpt = optimisticDirectMessages.get(target.key) || [];
  optimisticDirectMessages.set(target.key, [...existingOpt, optimisticMsg]);
  forceUnifiedScrollBottom = true;
  renderDrawer();
  const idem = makeIdempotencyKey('qcmd');
  const receiptId = 'local-qcmd-' + idem;
  const isCoord = target.kind === 'coordinator';
  pushLocalReceipt({
    id: receiptId,
    matchId: 'dashboard:' + idem,
    kind: 'message',
    actorId: target.actorId || '',
    title: (isCoord ? '指令给协调者' : '追问执行者') + ' · ' + text.slice(0, 40),
    stageLabel: '正在发送…',
    tone: 'pending',
  });
  try {
    const url = isCoord
      ? '/api/projects/' + encodeURIComponent(target.projectId) + '/messages'
      : '/api/tasks/' + encodeURIComponent(target.actorId) + '/messages';
    const body = isCoord
      ? {
        text,
        ...(target.businessTaskId ? { businessTaskId: target.businessTaskId } : {}),
        idempotencyKey: idem,
        mirrorToFeishu: Boolean(st.mirrorToFeishu),
        interruptCurrentTurn: Boolean(st.interruptCurrentTurn),
      }
      : {
        text,
        idempotencyKey: idem,
        mirrorToFeishu: false,
        interruptCurrentTurn: Boolean(st.interruptCurrentTurn),
      };
    const res = await postJson(url, body, idem);
    if (res.ok) {
      st.text = '';
      st.feedback = '已投递（' + (res.payload.status || 'pending') + '）';
      st.feedbackTone = 'ok';
      updateLocalReceipt(receiptId, {
        stageLabel: res.payload.status === 'delivered' ? '已投递目标执行体' : '已入队等待投递',
        tone: 'confirmed',
      });
      showToast('指令已发送');
      await refreshSnapshot(true);
      void reloadDrawerDetail();
    } else {
      optimisticDirectMessages.set(target.key, (optimisticDirectMessages.get(target.key) || []).filter(m => m.id !== optimisticMsg.id));
      st.feedback = res.payload.error || ('发送失败 (HTTP ' + res.status + ')');
      st.feedbackTone = 'err';
      updateLocalReceipt(receiptId, { stageLabel: '发送失败', tone: 'error', error: st.feedback });
    }
  } catch (err) {
    optimisticDirectMessages.set(target.key, (optimisticDirectMessages.get(target.key) || []).filter(m => m.id !== optimisticMsg.id));
    st.feedback = '网络异常：' + String(err?.message || err);
    st.feedbackTone = 'err';
    updateLocalReceipt(receiptId, { stageLabel: '网络异常', tone: 'error', error: st.feedback });
  } finally {
    st.sending = false;
    renderDrawer();
  }
}

function computeDrawerFootSig(current, st) {
  return JSON.stringify({
    tk: drawerTargetKey(),
    ia: isInteractive(),
    sel: composerSelectedTargetKey,
    hist: composerPinnedHistoryWorkerId,
    cur: current ? [current.key, current.kind, current.shortLabel, current.isHistory, current.isRunning, current.execution?.model, current.execution?.reasoningEffort, current.execution?.node, current.execution?.placementStatus, (current.execution?.candidateNodes || []).join('|'), current.execution?.queuePriority] : null,
    st: st ? [st.sending, st.feedback, st.feedbackTone, st.mirrorToFeishu, st.interruptCurrentTurn] : null,
  });
}

function renderDrawerFooter(fromPoll) {
  const foot = $('dr-foot');
  if (!foot) return;
  if (fromPoll && (isTypingInsideContainer(foot) || hasActiveSelectionInside(foot))) {
    return;
  }
  const targets = drawerComposerTargets();
  if (!drawerTarget || targets.length === 0) {
    if (fromPoll && lastDrawerFootSig === 'hidden') return;
    foot.hidden = true;
    setClass(foot, 'composer-bar', false);
    foot.replaceChildren();
    lastDrawerFootSig = 'hidden';
    return;
  }
  foot.hidden = false;
  setClass(foot, 'composer-bar', true);
  const canWrite = isInteractive();
  const current = targets.find(t => t.key === composerSelectedTargetKey) || targets[0];
  composerSelectedTargetKey = current.key;

  const st = getComposerState(current);
  const footSig = computeDrawerFootSig(current, st);
  if (fromPoll && footSig === lastDrawerFootSig) {
    return;
  }

  const frag = document.createDocumentFragment();

  const microBar = node('div', 'composer-micro-bar');
  const microLeft = node('div', 'composer-micro-left');
  const targetTag = node('span', 'composer-target-tag' + (current.isHistory ? ' is-history' : ''), '发给：' + current.shortLabel);
  targetTag.id = 'drawer-composer-target-label';
  targetTag.title = current.fullLabel;
  microLeft.append(targetTag);

  if (current.kind === 'worker' && current.execution) {
    microLeft.append(renderNodeBadge(current.execution.node, current.execution.backend, {
      ...current.execution,
      compact: true,
    }));
  }
  const effortChip = renderModelEffortChip(current.actorId, current.execution, current.shortLabel, true, current.isRunning);
  if (effortChip) microLeft.append(effortChip);

  const microRight = node('div', 'composer-micro-right');
  if (current.kind === 'coordinator') {
    const mChkWrap = node('label', 'inline-check');
    const mChk = node('input', '');
    mChk.type = 'checkbox';
    mChk.checked = Boolean(st.mirrorToFeishu);
    mChk.disabled = !canWrite || st.sending;
    mChk.addEventListener('change', () => { st.mirrorToFeishu = Boolean(mChk.checked); });
    mChkWrap.append(mChk, node('span', '', '同步飞书项目群'));
    microRight.append(mChkWrap);
  }
  const intWrap = node('label', 'inline-check');
  const intChk = node('input', '');
  intChk.type = 'checkbox';
  intChk.checked = Boolean(st.interruptCurrentTurn);
  intChk.disabled = !canWrite || st.sending;
  intChk.addEventListener('change', () => { st.interruptCurrentTurn = Boolean(intChk.checked); });
  intWrap.append(intChk, node('span', '', '忙碌时打断当前回合'));
  microRight.append(intWrap);
  if (!canWrite) {
    microRight.append(node('span', 'muted-note', '只读模式'));
  }

  microBar.append(microLeft, microRight);
  frag.append(microBar);

  const inRow = node('div', 'ask-input-row');
  const ta = node('textarea', 'ask-textarea');
  ta.id = 'drawer-composer-input';
  ta.rows = 2;
  ta.placeholder = current.kind === 'coordinator'
    ? '给项目协调者发指令或补充口径…（Enter 发送，Shift+Enter 换行）'
    : '直接追问' + current.shortLabel + '，例如确认影响范围或验证细节…（Enter 发送，Shift+Enter 换行）';
  ta.value = st.text || '';
  ta.disabled = !canWrite || st.sending;
  ta.addEventListener('input', () => { st.text = ta.value; });
  ta.addEventListener('keydown', ev => {
    if (ev && ev.key === 'Enter' && !ev.shiftKey) {
      if (typeof ev.preventDefault === 'function') ev.preventDefault();
      void submitDrawerComposer(current);
    }
  });
  const sendBtn = node('button', 'btn-cta', st.sending ? '发送中…' : '发送');
  sendBtn.id = 'drawer-composer-send';
  sendBtn.type = 'button';
  sendBtn.disabled = !canWrite || st.sending;
  sendBtn.addEventListener('click', () => void submitDrawerComposer(current));
  inRow.append(ta, sendBtn);
  frag.append(inRow);

  if (st.feedback) {
    frag.append(node('div', 'form-feedback ' + (st.feedbackTone || ''), st.feedback));
  }

  foot.replaceChildren(frag);
  lastDrawerFootSig = footSig;
}

function computeDrawerHeadSig(title, sup, item, headerActor, srcUrl) {
  return JSON.stringify({
    tk: drawerTargetKey(),
    tab: drawerTab,
    wide: drawerWide,
    ia: isInteractive(),
    title,
    sup: sup ? [sup.status, sup.subStatus, sup.subLabel, sup.tone] : null,
    ik: item?.kind || '',
    pn: item?.projectName || drawerDetail?.businessTask?.project?.name || '',
    sl: item?.sourceLabel || '',
    su: srcUrl || '',
    ha: headerActor ? [headerActor.id, headerActor.role, headerActor.status, headerActor.executionStatus, headerActor.execution?.model, headerActor.execution?.reasoningEffort, headerActor.execution?.node, headerActor.execution?.placementStatus, (headerActor.execution?.candidateNodes || []).join('|')] : null,
  });
}

function computeDrawerBodySig(item) {
  const tk = drawerTargetKey();
  if (drawerTab === 'diagnostics') {
    const actors = drawerTarget?.kind === 'business'
      ? (drawerDetail?.workers || [])
      : (drawerDetail?.task ? [drawerDetail.task] : []);
    return JSON.stringify({
      tk,
      tab: drawerTab,
      err: drawerError,
      ia: isInteractive(),
      sc: l3Scope,
      et: l3ExpandTools,
      fb: l3FollowBottom,
      hm: l3HasMore,
      lo: l3LoadingOlder,
      he: l3HistoryError,
      ss: streamState,
      ev: l3Events.map(e => [e.id, e.type, e.label, e.text, e.createdAt]),
      au: drawerDetail?.deliveryAudit || null,
      ac: actors.map(a => [a.id, a.status, a.executionStatus, a.threadId, a.turnId, a.uncertainBarrierCount, a.watchdog?.level, a.watchdog?.message, a.execution?.node, a.execution?.placementStatus, (a.execution?.candidateNodes || []).join('|'), a.execution?.queuePriority]),
    });
  }
  const workers = drawerTarget?.kind === 'business'
    ? (drawerDetail?.workers || [])
    : (drawerDetail?.task ? [drawerDetail.task] : []);
  const act = item?.inlineAction || null;
  let actDraft = null;
  if (act?.kind === 'decision') {
    const d = decisionDrafts.get(act.decisionId);
    actDraft = [d?.selectedOptionId, d?.customMode, d?.feedback, externalClosedDecisions.has(act.decisionId), inFlightActions.has('decision:' + act.decisionId)];
  } else if (act?.kind === 'native_question') {
    const d = questionDrafts.get(act.actorId + ':' + act.requestId);
    actDraft = [d?.feedback, inFlightActions.has('question:' + act.actorId + ':' + act.requestId)];
  } else if (act?.kind === 'incident') {
    const d = incidentDrafts.get(act.actorId);
    actDraft = [d?.feedback, [...inFlightActions].filter(k => k.includes(act.actorId))];
  }
  const bizIdForManual = drawerTarget?.kind === 'business' ? drawerDetail?.businessTask?.id : null;
  const manualDraftForSig = bizIdForManual ? manualArchiveDrafts.get(bizIdForManual) : null;
  const manualArchiveSig = bizIdForManual
    ? [
      manualDraftForSig?.outcome || 'delivered',
      Boolean(manualDraftForSig?.autoFinishWorkers),
      manualDraftForSig?.feedback || '',
      manualDraftForSig?.feedbackTone || '',
      inFlightActions.has('lifecycle:' + bizIdForManual),
    ]
    : null;
  const targets = drawerComposerTargets();
  const currentTarget = targets.find(t => t.key === composerSelectedTargetKey) || targets[0] || null;
  const directMsgs = currentTarget ? resolveDirectChatMessages(currentTarget) : [];
  return JSON.stringify({
    tk,
    tab: drawerTab,
    ld: drawerLoading,
    err: drawerError,
    ia: isInteractive(),
    sf: unifiedStreamFilter,
    fc: focusChatMode,
    sel: currentTarget?.key || '',
    hist: composerPinnedHistoryWorkerId,
    pr: expandedPriorDrawers.has(tk),
    targets: targets.map(t => [t.key, t.shortLabel, t.isHistory]),
    msgs: directMsgs.map(m => [m.id, m.role, m.text, m.createdAt, m.status]),
    act,
    actDraft,
    manualArchiveSig,
    bt: drawerDetail?.businessTask ? [
      drawerDetail.businessTask.updatedAt,
      drawerDetail.businessTask.version,
      drawerDetail.businessTask.declaredStatus,
      drawerDetail.businessTask.derivedSubStatus,
      drawerDetail.businessTask.statusNote,
      drawerDetail.businessTask.closureOutcome,
      drawerDetail.businessTask.summary,
      drawerDetail.businessTask.deliverables,
      drawerDetail.businessTask.dependencies,
      drawerDetail.businessTask.watches,
      drawerDetail.businessTask.supervisory,
      drawerDetail.businessTask.decisionSummary,
    ] : null,
    tkCard: drawerDetail?.task ? [
      drawerDetail.task.updatedAt,
      drawerDetail.task.status,
      drawerDetail.task.executionStatus,
      drawerDetail.task.supervisory,
      drawerDetail.task.decisionSummary,
      drawerDetail.task.execution,
      drawerDetail.task.completion,
    ] : null,
    ws: workers.map(w => {
      const p = effectiveActorPlan(w);
      return [
        w.id,
        w.displayTitle || w.title,
        w.status,
        w.executionStatus,
        w.updatedAt,
        w.supervisory,
        w.decisionSummary?.text,
        w.execution,
        w.completion,
        p ? [p.completedCount, p.totalCount, p.currentStepIndex, p.currentStepTitle, p.stalled, p.stallLabel, p.updatedAt] : null,
      ];
    }),
    ms: (drawerDetail?.milestones || []).map(m => [m.id, m.badge, m.text, m.createdAt, m.references]),
  });
}

function renderDrawer(fromPoll) {
  if (!drawerTarget) return;
  const head = $('dr-head');
  const body = $('dr-body');
  const item = resolveDrawerSupervisoryItem();
  const title = drawerTarget.kind === 'business'
    ? (drawerDetail?.businessTask?.title || snapshotIndex.businessById.get(drawerTarget.businessTaskId)?.title || item?.title || drawerTarget.businessTaskId)
    : (drawerDetail?.task?.displayTitle || drawerDetail?.task?.title || snapshotIndex.taskById.get(drawerTarget.taskId)?.displayTitle || snapshotIndex.taskById.get(drawerTarget.taskId)?.title || item?.title || drawerTarget.taskId);
  const sup = drawerTarget.kind === 'business'
    ? (drawerDetail?.businessTask?.supervisory || item?.supervisory)
    : (drawerDetail?.task?.supervisory || item?.supervisory);

  const workers = drawerTarget.kind === 'business'
    ? (drawerDetail?.workers || [])
    : (drawerDetail?.task ? [drawerDetail.task] : []);
  const { primary: primaryActor } = partitionDrawerWorkers(workers);
  const headerActor = primaryActor || drawerDetail?.coordinator || drawerDetail?.task || null;

  const srcUrl = drawerTarget.kind === 'business'
    ? (drawerDetail?.businessTask?.source?.kind === 'issue' ? safeHttpUrl(drawerDetail.businessTask.source.url) : safeHttpUrl(item?.sourceUrl))
    : safeHttpUrl(drawerDetail?.task?.sourceUrl || item?.sourceUrl);

  if (head && !(fromPoll && hasActiveSelectionInside(head))) {
    const headSig = computeDrawerHeadSig(title, sup, item, headerActor, srcUrl);
    if (!fromPoll || headSig !== lastDrawerHeadSig) {
      const left = node('div', 'dr-head-left');
      const tRow = node('div', 'dr-title-row');
      if (item) {
        const tag = unitTagInfo(item.kind);
        tRow.append(node('span', tag.cls, tag.label));
      }
      const h3 = node('h3', 'dr-title', title);
      h3.title = title;
      tRow.append(h3);
      left.append(tRow);

      const sub = node('div', 'dr-sub');
      if (sup) {
        const stTone = sup.status === 'archived' && sup.subStatus === 'delivered' ? 'ok' : (sup.tone || 'calm');
        const stPill = node('span', 'pill ' + stTone);
        stPill.append(node('span', 'dot ' + (stTone === 'calm' ? '' : stTone)), node('span', '', sup.subLabel));
        sub.append(stPill);
      }
      const projLabel = item?.projectName || drawerDetail?.businessTask?.project?.name || '';
      const coordOrProj = drawerTarget.kind === 'business'
        ? formatProjectCoordinatorLabel(projLabel)
        : projLabel;
      if (coordOrProj) sub.append(node('span', '', coordOrProj));

      if (headerActor?.execution) {
        const ownerLabel = headerActor.role === 'coordinator' ? '项目协调者' : '当前执行者';
        const isRunning = headerActor.status === 'running' || headerActor.executionStatus === 'running';
        const headerBadge = renderNodeBadge(
          headerActor.execution.node,
          headerActor.execution.backend,
          headerActor.execution,
        );
        sub.append(node('span', 'dr-sub-sep', '·'), headerBadge);
        const chip = renderModelEffortChip(headerActor.id, headerActor.execution, ownerLabel, true, isRunning);
        if (chip) {
          sub.append(chip);
        }
      }

      if (srcUrl) {
        sub.append(node('span', 'dr-sub-sep', '·'));
        const srcLabel = item?.sourceLabel || '外部来源';
        const ext = node('a', 'ext-link-pill', srcLabel + ' ↗');
        ext.href = srcUrl;
        ext.target = '_blank';
        ext.rel = 'noreferrer';
        sub.append(ext);
      }
      left.append(sub);

      const right = node('div', 'dr-head-right');
      const tabs = node('div', 'seg-tabs');
      const ovTab = node('button', 'seg-tab' + (drawerTab === 'overview' ? ' active' : ''), '概览与交付');
      ovTab.id = 'drawer-tab-overview';
      ovTab.type = 'button';
      ovTab.addEventListener('click', () => {
        drawerTab = 'overview';
        closeStream();
        renderDrawer();
      });
      const dgTab = node('button', 'seg-tab' + (drawerTab === 'diagnostics' ? ' active' : ''), '过程与排障');
      dgTab.id = 'drawer-tab-diagnostics';
      dgTab.type = 'button';
      dgTab.addEventListener('click', () => {
        drawerTab = 'diagnostics';
        renderDrawer();
        connectL3Stream();
      });
      tabs.append(ovTab, dgTab);

      const wideBtn = node('button', 'btn-ghost', drawerWide ? '还原宽度' : '加宽');
      wideBtn.id = 'drawer-wide-btn';
      wideBtn.type = 'button';
      wideBtn.title = '快速切换宽屏，也可按住抽屉左边缘拖拽调整宽度';
      wideBtn.addEventListener('click', () => {
        const vw = getViewportWidth();
        const nextW = drawerWide
          ? defaultDrawerWidthPx()
          : Math.min(1120, Math.round(vw * 0.80));
        applyDrawerWidth(nextW, true);
        renderDrawer();
      });
      const closeBtn = node('button', 'icon-btn', '✕');
      closeBtn.id = 'drawer-close-btn';
      closeBtn.type = 'button';
      closeBtn.title = '关闭抽屉 (ESC)';
      closeBtn.addEventListener('click', closeDrawer);
      right.append(tabs, wideBtn, closeBtn);
      head.replaceChildren(left, right);
      lastDrawerHeadSig = headSig;
    }
  }

  if (body && !(fromPoll && (isTypingInsideContainer(body) || hasActiveSelectionInside(body)))) {
    const bodySig = computeDrawerBodySig(item);
    if (!fromPoll || bodySig !== lastDrawerBodySig) {
      setClass(body, 'focus-chat', drawerTab === 'overview' && focusChatMode);
      if (drawerTab === 'diagnostics') {
        renderL3BodyInto(body);
      } else {
        const prevBodyTop = Number(body.scrollTop) || 0;
        renderL2OverviewInto(body);
        if (!focusChatMode && prevBodyTop > 0) body.scrollTop = prevBodyTop;
      }
      lastDrawerBodySig = computeDrawerBodySig(item);
    }
  }
  renderDrawerFooter(fromPoll);
}

/* =========================================================
   Modals: Dispatch / Coordinators & Slots / Command Palette
   ========================================================= */

function closeAllModals() {
  openModalName = null;
  lastCoordModalSig = '';
  const mask = $('modal-mask');
  if (mask) mask.hidden = true;
  for (const id of ['dispatch-modal', 'coord-modal', 'rules-modal', 'triage-modal', 'cmdk-modal']) {
    const el = $(id);
    if (el) el.hidden = true;
  }
}

function defaultModalProjectId() {
  const projects = snapshot?.projects || [];
  if (projectFilter && projects.some(p => p.id === projectFilter)) return projectFilter;
  return projects[0]?.id || '';
}

function populateModalProjectSelect(selectId, selectedId) {
  const select = $(selectId);
  if (!select) return '';
  const projects = snapshot?.projects || [];
  const frag = document.createDocumentFragment();
  for (const p of projects) {
    const opt = node('option', '', p.name);
    opt.value = p.id;
    frag.append(opt);
  }
  select.replaceChildren(frag);
  const resolved = selectedId && projects.some(p => p.id === selectedId) ? selectedId : (projects[0]?.id || '');
  select.value = resolved;
  return resolved;
}

function openModal(name, opts) {
  closeAllModals();
  openModalName = name;
  const mask = $('modal-mask');
  if (mask) mask.hidden = false;
  if (name === 'dispatch') {
    const modal = $('dispatch-modal');
    if (modal) modal.hidden = false;
    populateDispatchProjects();
    if (opts?.projectId) {
      const sel = $('dispatch-project');
      if (sel) sel.value = opts.projectId;
    }
    const fb = $('dispatch-feedback');
    if (fb) fb.hidden = true;
    const ta = $('dispatch-text');
    if (ta) {
      if (typeof opts?.prefillText === 'string') ta.value = opts.prefillText;
      if (typeof ta.focus === 'function') ta.focus();
    }
  } else if (name === 'coord') {
    const modal = $('coord-modal');
    if (modal) modal.hidden = false;
    renderCoordModalBody();
  } else if (name === 'rules') {
    const modal = $('rules-modal');
    if (modal) modal.hidden = false;
    const targetProject = populateModalProjectSelect('rules-project-select', opts?.projectId || rulesModalState.projectId || defaultModalProjectId());
    rulesModalState.projectId = targetProject;
    rulesModalState.editor = null;
    rulesModalState.archiving = null;
    renderRulesModalBody();
    if (targetProject) void loadProjectRules(targetProject);
  } else if (name === 'triage') {
    const modal = $('triage-modal');
    if (modal) modal.hidden = false;
    const targetProject = populateModalProjectSelect('triage-project-select', opts?.projectId || triageModalState.projectId || defaultModalProjectId());
    triageModalState.projectId = targetProject;
    renderTriageModalBody();
    if (targetProject) void loadProjectTriageIssues(targetProject);
  } else if (name === 'cmdk') {
    const modal = $('cmdk-modal');
    if (modal) modal.hidden = false;
    cmdkQuery = '';
    cmdkIndex = 0;
    const inp = $('cmdk-input');
    if (inp) {
      inp.value = '';
      if (typeof inp.focus === 'function') inp.focus();
    }
    renderCmdk();
  }
}

function populateDispatchProjects() {
  const select = $('dispatch-project');
  if (!select) return;
  const projects = snapshot?.projects || [];
  const frag = document.createDocumentFragment();
  for (const p of projects) {
    const opt = node('option', '', p.name);
    opt.value = p.id;
    frag.append(opt);
  }
  select.replaceChildren(frag);
  if (projectFilter && projects.some(p => p.id === projectFilter)) {
    select.value = projectFilter;
  } else {
    select.value = projects[0]?.id || '';
  }
}

async function submitDispatchModal() {
  const select = $('dispatch-project');
  const ta = $('dispatch-text');
  const mirrorChk = $('dispatch-mirror');
  const intChk = $('dispatch-interrupt');
  const fb = $('dispatch-feedback');
  const btn = $('dispatch-submit-btn');
  const projectId = select ? select.value : '';
  const text = ta ? ta.value.trim() : '';
  if (!projectId) {
    if (fb) { fb.hidden = false; fb.textContent = '请先选择一个目标项目。'; }
    return;
  }
  if (!text) {
    if (fb) { fb.hidden = false; fb.textContent = '请输入任务目标或指令内容。'; }
    return;
  }
  if (inFlightActions.has('dispatch-modal')) return;
  inFlightActions.add('dispatch-modal');
  if (btn) btn.disabled = true;
  if (fb) fb.hidden = true;
  const idem = makeIdempotencyKey('dispatch');
  const receiptId = 'local-dispatch-' + idem;
  pushLocalReceipt({
    id: receiptId,
    matchId: 'dashboard:' + idem,
    kind: 'message',
    actorId: snapshotIndex.projectById.get(projectId)?.coordinatorTaskId || '',
    title: '下达任务 · ' + text.slice(0, 48),
    stageLabel: '正在发送给项目协调者…',
    tone: 'pending',
  });
  try {
    const res = await postJson(
      '/api/projects/' + encodeURIComponent(projectId) + '/messages',
      {
        text,
        idempotencyKey: idem,
        mirrorToFeishu: Boolean(mirrorChk ? mirrorChk.checked : true),
        interruptCurrentTurn: Boolean(intChk ? intChk.checked : false),
      },
      idem,
    );
    if (res.ok) {
      if (ta) ta.value = '';
      updateLocalReceipt(receiptId, {
        stageLabel: res.payload.status === 'delivered' ? '已投递协调者' : '已入队等待协调者处理',
        tone: 'confirmed',
        mirrorStatus: res.payload.mirrored ? 'pending' : null,
        mirrorLabel: res.payload.mirrored ? '同步飞书群中' : null,
      });
      closeAllModals();
      showToast('已下达指令给项目协调者');
      await refreshSnapshot(true);
    } else {
      const msg = res.payload.error || ('发送失败 (HTTP ' + res.status + ')');
      if (fb) { fb.hidden = false; fb.textContent = msg; }
      updateLocalReceipt(receiptId, { stageLabel: '发送失败', tone: 'error', error: msg });
    }
  } catch (err) {
    const msg = '网络异常：' + String(err?.message || err);
    if (fb) { fb.hidden = false; fb.textContent = msg; }
    updateLocalReceipt(receiptId, { stageLabel: '网络异常', tone: 'error', error: msg });
  } finally {
    inFlightActions.delete('dispatch-modal');
    if (btn) btn.disabled = false;
  }
}

function renderCoordModalBody(fromPoll) {
  const body = $('coord-modal-body');
  if (!body) return;
  if (fromPoll && hasActiveSelectionInside(body)) return;
  const rawSlots = supView.workerSlots;
  const slots = Array.isArray(rawSlots) ? rawSlots : (rawSlots?.nodes || []);
  const sharedQueue = Array.isArray(rawSlots) ? [] : (rawSlots?.sharedQueue || []);
  const now = currentNow();
  const sig = JSON.stringify({
    c: supView.coordinators || [],
    s: rawSlots || [],
    w: sharedQueue.map(q => formatDurationShort(Math.max(0, now - (q.queuedAt || now)))),
  });
  if (fromPoll && sig === lastCoordModalSig) return;
  const prevTop = Number(body.scrollTop) || 0;
  const frag = document.createDocumentFragment();

  const projectNameById = new Map();
  for (const [pid, proj] of snapshotIndex.projectById.entries()) {
    if (proj?.name) projectNameById.set(pid, proj.name);
  }
  for (const c of supView.coordinators || []) {
    if (c.projectId && c.projectName) projectNameById.set(c.projectId, c.projectName);
  }

  const resolveSharedTaskTitle = taskId => {
    const t = snapshotIndex.taskById.get(taskId);
    if (t && (t.displayTitle || t.title)) return t.displayTitle || t.title;
    for (const item of supView.items || []) {
      if (item.actorId === taskId && item.title) return item.title;
    }
    for (const biz of snapshot?.businessTasks || []) {
      const w = (biz.workers || []).find(candidate => candidate.id === taskId);
      if (w && (w.displayTitle || w.title)) return w.displayTitle || w.title;
    }
    return taskId.length > 16 ? taskId.slice(0, 12) + '…' : taskId;
  };

  frag.append(node('div', 'form-label', '项目协调者运行态 (' + (supView.coordinators || []).length + ')'));
  if ((supView.coordinators || []).length === 0) {
    frag.append(node('div', 'muted-note', '暂无已配置项目协调者。'));
  } else {
    for (const c of supView.coordinators) {
      const card = node('div', 'coord-card');
      const head = node('div', 'coord-head');
      head.append(node('strong', '', c.projectName));
      const right = node('div', 'btn-row');
      right.append(node('span', 'pill ' + (c.supervisory?.tone || 'calm'), c.supervisory?.subLabel || '待命'));
      right.append(node('span', 'pill ' + (c.feishuBound ? 'ok' : 'calm'), c.feishuBound ? '飞书群已绑' : '未绑飞书群'));
      const openBtn = node('button', 'act-btn ghost', '打开详情');
      openBtn.type = 'button';
      openBtn.addEventListener('click', () => {
        closeAllModals();
        openActorDrawer(c.coordinatorTaskId, 'overview');
      });
      right.append(openBtn);
      head.append(right);
      card.append(head);
      card.append(node('div', 'muted-note tnum', '会话代际 Gen ' + c.sessionGeneration + ' · 回合数 ' + c.sessionTurnCount + ' · 待拍板 ' + c.openDecisionCount + ' · 原生审批 ' + c.pendingApprovalCount));
      if (c.decisionSummary?.text) card.append(node('div', 'sum-main', c.decisionSummary.text));
      frag.append(card);
    }
  }

  frag.append(node('div', 'form-label', '物理机并发槽位 (' + slots.length + ')'));
  if (slots.length === 0) {
    frag.append(node('div', 'muted-note', '当前无并发槽位占用或未启用物理机上限。'));
  } else {
    for (const s of slots) {
      const nodeName = s.node || s.routeKey || '';
      const card = node('div', 'slot-card tnum');
      card.dataset.slotNode = nodeName;
      const active = (s.runningTaskIds?.length || 0) + (s.reservedTaskIds?.length || 0);
      const limit = s.limit;
      const isOvershoot = Boolean(limit && limit > 0 && active > limit);
      const suspended = s.suspendedTaskIds?.length || 0;
      const queued = s.queued?.length || 0;

      const top = node('div', 'slot-card-top');
      top.append(node('span', 'mono slot-node-name', nodeName));
      const right = node('div', 'slot-bar-wrap');
      if (limit && limit > 0) {
        const bar = node('div', 'slot-bar');
        const fill = node('div', 'slot-bar-fill' + (isOvershoot ? ' full overshoot' : active >= limit ? ' full' : ''));
        fill.style.width = Math.min(100, Math.round((active / limit) * 100)) + '%';
        bar.append(fill);
        right.append(bar);
        right.append(node('span', '', active + '/' + limit + ' 槽位'));
      } else {
        right.append(node('span', '', active + ' 运行中（不限额）'));
      }
      top.append(right);
      card.append(top);

      const metaRow = node('div', 'slot-card-meta');
      const byProjectEntries = Object.entries(s.runningByProject || {})
        .filter(([, count]) => Number(count) > 0)
        .sort((a, b) => Number(b[1]) - Number(a[1]) || a[0].localeCompare(b[0]));
      const breakdownText = byProjectEntries.length > 0
        ? byProjectEntries.map(([pid, count]) => (projectNameById.get(pid) || pid) + ' ×' + count).join(' · ')
        : (active > 0 ? '预占启动中' : '当前空闲');
      metaRow.append(node('span', 'slot-breakdown', breakdownText));

      const badges = node('div', 'slot-badges');
      if (isOvershoot) {
        const ovBadge = node('span', 'pill err', '审批恢复回弹');
        ovBadge.dataset.slotBadge = 'overshoot';
        badges.append(ovBadge);
      }
      if (suspended > 0) {
        const suspBadge = node('span', 'pill info', '等审批已释槽 ' + suspended);
        suspBadge.dataset.slotBadge = 'suspended';
        badges.append(suspBadge);
      }
      if (queued > 0) {
        const qBadge = node('span', 'pill warn', '本机排队 ' + queued);
        qBadge.dataset.slotBadge = 'queued';
        badges.append(qBadge);
      }
      if (badges.childNodes.length > 0) metaRow.append(badges);
      card.append(metaRow);
      frag.append(card);
    }
  }

  frag.append(node('div', 'form-label', sharedQueue.length > 0 ? '跨节点共享等待池 (' + sharedQueue.length + ')' : '跨节点共享等待池'));
  if (sharedQueue.length === 0) {
    frag.append(node('div', 'muted-note', '当前无待分配节点的共享排队任务'));
  } else {
    const sharedList = node('div', 'slot-shared-list');
    for (const entry of sharedQueue) {
      const itemEl = node('div', 'slot-shared-item tnum');
      itemEl.dataset.sharedTaskId = entry.taskId;
      const left = node('div', 'slot-shared-left');
      const prioLabel = QUEUE_PRIORITY_LABELS[entry.priority] || '普通';
      const prioTone = entry.priority === 'user_followup' ? 'err' : entry.priority === 'high' ? 'warn' : 'calm';
      left.append(node('span', 'pill ' + prioTone, prioLabel));
      const titleText = resolveSharedTaskTitle(entry.taskId);
      const titleEl = node('span', 'slot-shared-title', titleText);
      titleEl.title = titleText + ' (' + entry.taskId + ')';
      left.append(titleEl);

      const right = node('div', 'slot-shared-right');
      const candText = Array.isArray(entry.candidateNodes) && entry.candidateNodes.length > 0
        ? '候选：' + entry.candidateNodes.join(' → ')
        : '候选：待定';
      right.append(node('span', 'mono', candText));
      const waitText = '等待 ' + formatDurationShort(Math.max(0, now - (entry.queuedAt || now)));
      right.append(node('span', '', waitText));

      itemEl.append(left, right);
      sharedList.append(itemEl);
    }
    frag.append(sharedList);
  }

  body.replaceChildren(frag);
  if (prevTop > 0) body.scrollTop = prevTop;
  lastCoordModalSig = sig;
}

async function loadProjectRules(projectId) {
  if (!projectId) return;
  rulesModalState.projectId = projectId;
  rulesModalState.loading = true;
  rulesModalState.error = '';
  renderRulesModalBody();
  try {
    const res = await fetch('/api/projects/' + encodeURIComponent(projectId) + '/rules');
    const payload = await res.json().catch(() => ({}));
    if (rulesModalState.projectId !== projectId) return;
    if (!res.ok) {
      rulesModalState.error = payload.error || ('加载失败 (HTTP ' + res.status + ')');
      rulesModalState.data = null;
    } else {
      rulesModalState.data = payload;
    }
  } catch (err) {
    if (rulesModalState.projectId !== projectId) return;
    rulesModalState.error = '网络异常：' + String(err?.message || err);
    rulesModalState.data = null;
  } finally {
    if (rulesModalState.projectId === projectId) {
      rulesModalState.loading = false;
      renderRulesModalBody();
    }
  }
}

async function submitRuleEditor() {
  const ed = rulesModalState.editor;
  const projectId = rulesModalState.projectId;
  if (!ed || !projectId || ed.saving) return;
  const key = String(ed.key || '').trim();
  const text = String(ed.text || '').trim();
  if (!key) {
    ed.feedback = '请填写规则或备忘的唯一键名（如 rule:verify-policy）。';
    renderRulesModalBody();
    return;
  }
  if (!text) {
    ed.feedback = '请填写规则或备忘正文内容。';
    renderRulesModalBody();
    return;
  }
  ed.saving = true;
  ed.feedback = '';
  renderRulesModalBody();
  const idem = makeIdempotencyKey('rule-upsert');
  try {
    const res = await postJson(
      '/api/projects/' + encodeURIComponent(projectId) + '/rules',
      {
        key,
        kind: ed.kind,
        scope: ed.scope,
        text: ed.text,
        idempotencyKey: idem,
      },
      idem,
    );
    if (res.ok) {
      rulesModalState.editor = null;
      rulesModalState.tab = ed.kind === 'rule' ? 'rules' : 'notes';
      showToast('已保存规则/备忘：' + key);
      await Promise.all([loadProjectRules(projectId), refreshSnapshot(true)]);
    } else {
      ed.saving = false;
      ed.feedback = res.payload?.error || ('保存失败 (HTTP ' + res.status + ')');
      renderRulesModalBody();
    }
  } catch (err) {
    ed.saving = false;
    ed.feedback = '网络异常：' + String(err?.message || err);
    renderRulesModalBody();
  }
}

async function submitRuleArchive() {
  const arc = rulesModalState.archiving;
  const projectId = rulesModalState.projectId;
  if (!arc || !projectId || arc.saving) return;
  arc.saving = true;
  arc.feedback = '';
  renderRulesModalBody();
  const idem = makeIdempotencyKey('rule-archive');
  try {
    const reason = String(arc.reason || '').trim();
    const res = await postJson(
      '/api/projects/' + encodeURIComponent(projectId) + '/rules/archive',
      {
        key: arc.key,
        scope: arc.scope,
        ...(reason ? { reason } : {}),
        idempotencyKey: idem,
      },
      idem,
    );
    if (res.ok) {
      rulesModalState.archiving = null;
      showToast('已归档：' + arc.key);
      await Promise.all([loadProjectRules(projectId), refreshSnapshot(true)]);
    } else {
      arc.saving = false;
      arc.feedback = res.payload?.error || ('归档失败 (HTTP ' + res.status + ')');
      renderRulesModalBody();
    }
  } catch (err) {
    arc.saving = false;
    arc.feedback = '网络异常：' + String(err?.message || err);
    renderRulesModalBody();
  }
}

function renderRulesModalBody() {
  const body = $('rules-modal-body');
  if (!body) return;
  const frag = document.createDocumentFragment();
  const canWrite = isInteractive();
  const data = rulesModalState.data;
  const counts = data?.counts || { activeRules: 0, activeNotes: 0, archived: 0 };

  if (!rulesModalState.projectId) {
    frag.append(node('div', 'muted-note', '暂无可用项目。'));
    body.replaceChildren(frag);
    return;
  }

  const toolbar = node('div', 'rules-toolbar');
  const tabs = node('div', 'seg-tabs');
  const tabDefs = [
    { key: 'rules', label: '生效规则 (' + counts.activeRules + ')' },
    { key: 'notes', label: '参考备忘 (' + counts.activeNotes + ')' },
    { key: 'archived', label: '已归档 (' + counts.archived + ')' },
  ];
  for (const td of tabDefs) {
    const b = node('button', 'seg-tab' + (rulesModalState.tab === td.key ? ' active' : ''), td.label);
    b.type = 'button';
    b.dataset.rulesTab = td.key;
    b.addEventListener('click', () => {
      rulesModalState.tab = td.key;
      rulesModalState.archivedLimit = 30;
      renderRulesModalBody();
    });
    tabs.append(b);
  }

  const right = node('div', 'rules-toolbar-right');
  const search = node('input', 'rules-search');
  search.type = 'search';
  search.placeholder = '按 key 或正文筛选…';
  search.value = rulesModalState.query || '';
  search.addEventListener('input', () => {
    rulesModalState.query = search.value || '';
    renderRulesModalBody();
  });
  right.append(search);

  const newBtn = node('button', 'tb-btn primary', '+ 新建规则/备忘');
  newBtn.id = 'rules-new-btn';
  newBtn.type = 'button';
  newBtn.disabled = !canWrite;
  newBtn.title = canWrite ? '新增一条热规则或参考备忘' : '只读模式不可编辑';
  newBtn.addEventListener('click', () => {
    rulesModalState.archiving = null;
    rulesModalState.editor = {
      mode: 'create',
      key: '',
      kind: rulesModalState.tab === 'notes' ? 'note' : 'rule',
      scope: 'project',
      text: '',
      saving: false,
      feedback: '',
    };
    renderRulesModalBody();
  });
  right.append(newBtn);
  toolbar.append(tabs, right);
  frag.append(toolbar);

  if (!canWrite) {
    frag.append(node('div', 'muted-note', '当前为只读模式，仅可查阅历史与生效规则；启用交互控制后可直接新建、修改与归档。'));
  }

  if (rulesModalState.editor) {
    const ed = rulesModalState.editor;
    const form = node('div', 'rule-editor');
    form.dataset.section = 'rule-editor';
    const titleText = ed.mode === 'create'
      ? '新建规则 / 参考备忘'
      : ed.mode === 'restore'
        ? '从归档恢复为生效：' + ed.key
        : '编辑：' + ed.key;
    form.append(node('div', 'form-label', titleText));

    const grid = node('div', 'rule-editor-grid');
    const keyField = node('label', 'form-field');
    keyField.append(node('span', 'form-label', '键名 (key)'));
    const keyInput = node('input', 'fc-input mono');
    keyInput.type = 'text';
    keyInput.id = 'rule-editor-key';
    keyInput.placeholder = '如 rule:verify-policy';
    keyInput.value = ed.key || '';
    keyInput.disabled = ed.saving || ed.mode !== 'create';
    keyInput.addEventListener('input', () => { ed.key = keyInput.value; });
    keyField.append(keyInput);

    const kindField = node('label', 'form-field');
    kindField.append(node('span', 'form-label', '类型'));
    const kindSel = node('select', 'fc-input');
    kindSel.id = 'rule-editor-kind';
    kindSel.disabled = ed.saving;
    const optRule = node('option', '', '热规则（每轮注入）');
    optRule.value = 'rule';
    const optNote = node('option', '', '参考备忘（按需查询）');
    optNote.value = 'note';
    kindSel.append(optRule, optNote);
    kindSel.value = ed.kind;
    kindSel.addEventListener('change', () => { ed.kind = kindSel.value; });
    kindField.append(kindSel);

    const scopeField = node('label', 'form-field');
    scopeField.append(node('span', 'form-label', '可见范围'));
    const scopeSel = node('select', 'fc-input');
    scopeSel.id = 'rule-editor-scope';
    scopeSel.disabled = ed.saving || ed.mode !== 'create';
    const optProj = node('option', '', '项目共享（协调者 + 执行者）');
    optProj.value = 'project';
    const optCoord = node('option', '', '仅协调者');
    optCoord.value = 'coordinator';
    scopeSel.append(optProj, optCoord);
    scopeSel.value = ed.scope;
    scopeSel.addEventListener('change', () => { ed.scope = scopeSel.value; });
    scopeField.append(scopeSel);

    grid.append(keyField, kindField, scopeField);
    form.append(grid);

    const textField = node('label', 'form-field');
    textField.append(node('span', 'form-label', '正文内容'));
    const ta = node('textarea', 'fc-input');
    ta.id = 'rule-editor-text';
    ta.rows = 5;
    ta.placeholder = '输入长期规则或备忘正文…';
    ta.value = ed.text || '';
    ta.disabled = ed.saving;
    ta.addEventListener('input', () => { ed.text = ta.value; });
    textField.append(ta);
    form.append(textField);

    if (ed.feedback) {
      form.append(node('div', 'form-feedback', ed.feedback));
    }

    const actions = node('div', 'btn-row');
    const cancelBtn = node('button', 'btn-ghost', '取消');
    cancelBtn.type = 'button';
    cancelBtn.disabled = ed.saving;
    cancelBtn.addEventListener('click', () => {
      rulesModalState.editor = null;
      renderRulesModalBody();
    });
    const saveBtn = node('button', 'btn-cta', ed.saving ? '保存中…' : '保存热生效');
    saveBtn.id = 'rule-editor-save-btn';
    saveBtn.type = 'button';
    saveBtn.disabled = ed.saving;
    saveBtn.addEventListener('click', () => void submitRuleEditor());
    actions.append(cancelBtn, saveBtn);
    form.append(actions);
    frag.append(form);
  }

  if (rulesModalState.loading && !data) {
    frag.append(node('div', 'muted-note', '正在加载规则与备忘…'));
    body.replaceChildren(frag);
    return;
  }
  if (rulesModalState.error) {
    frag.append(node('div', 'form-feedback', rulesModalState.error));
    body.replaceChildren(frag);
    return;
  }

  const q = (rulesModalState.query || '').trim().toLowerCase();
  const list = (data?.rules || []).filter(rec => {
    if (rulesModalState.tab === 'rules' && !(rec.status === 'active' && rec.kind === 'rule')) return false;
    if (rulesModalState.tab === 'notes' && !(rec.status === 'active' && rec.kind === 'note')) return false;
    if (rulesModalState.tab === 'archived' && rec.status !== 'archived') return false;
    if (q && !(rec.key + ' ' + rec.text).toLowerCase().includes(q)) return false;
    return true;
  });

  if (list.length === 0) {
    const emptyText = rulesModalState.tab === 'rules'
      ? '当前没有匹配的生效热规则。'
      : rulesModalState.tab === 'notes'
        ? '当前没有匹配的参考备忘。'
        : '当前没有已归档规则或备忘。';
    frag.append(node('div', 'board-empty', emptyText));
  } else {
    const listWrap = node('div', 'rule-list');
    const visibleList = rulesModalState.tab === 'archived'
      ? list.slice(0, rulesModalState.archivedLimit || 30)
      : list;
    for (const rec of visibleList) {
      const scopeKind = rec.scope?.kind || 'project';
      const card = node('div', 'rule-card' + (rec.status === 'archived' ? ' is-archived' : ''));
      card.dataset.ruleKey = rec.key;
      const head = node('div', 'rule-card-head');
      const meta = node('div', 'rule-card-meta');
      meta.append(node('span', 'rule-key', rec.key));
      meta.append(node('span', 'pill ' + (rec.kind === 'rule' ? 'info' : 'calm'), rec.kind === 'rule' ? '热规则' : '备忘'));
      meta.append(node('span', 'pill calm', scopeKind === 'coordinator' ? '仅协调者' : '项目共享'));
      meta.append(node('span', 'muted-note tnum', 'v' + rec.version + ' · ' + formatRelativeTime(rec.createdAt)));
      head.append(meta);

      const btns = node('div', 'btn-row');
      if (rec.status === 'active') {
        const editBtn = node('button', 'act-btn ghost', '编辑');
        editBtn.type = 'button';
        editBtn.disabled = !canWrite;
        editBtn.addEventListener('click', () => {
          rulesModalState.archiving = null;
          rulesModalState.editor = {
            mode: 'edit',
            key: rec.key,
            kind: rec.kind,
            scope: scopeKind,
            text: rec.text,
            saving: false,
            feedback: '',
          };
          renderRulesModalBody();
        });
        const archBtn = node('button', 'act-btn ghost', '归档');
        archBtn.type = 'button';
        archBtn.disabled = !canWrite;
        archBtn.addEventListener('click', () => {
          rulesModalState.editor = null;
          rulesModalState.archiving = {
            key: rec.key,
            scope: scopeKind,
            reason: '',
            saving: false,
            feedback: '',
          };
          renderRulesModalBody();
        });
        btns.append(editBtn, archBtn);
      } else {
        const restoreBtn = node('button', 'act-btn ghost', '恢复为生效');
        restoreBtn.type = 'button';
        restoreBtn.disabled = !canWrite;
        restoreBtn.addEventListener('click', () => {
          rulesModalState.archiving = null;
          rulesModalState.editor = {
            mode: 'restore',
            key: rec.key,
            kind: rec.kind,
            scope: scopeKind,
            text: String(rec.text || '').replace(/\n\n\[归档原因\][\s\S]*$/, ''),
            saving: false,
            feedback: '',
          };
          renderRulesModalBody();
        });
        btns.append(restoreBtn);
      }
      head.append(btns);
      card.append(head);

      const bodyEl = node('div', 'rule-card-body', rec.text);
      card.append(bodyEl);

      if (rulesModalState.archiving && rulesModalState.archiving.key === rec.key && rulesModalState.archiving.scope === scopeKind) {
        const arc = rulesModalState.archiving;
        const arcBar = node('div', 'rule-archive-inline');
        const reasonInput = node('input', 'fc-input');
        reasonInput.type = 'text';
        reasonInput.placeholder = '可选：填写归档原因…';
        reasonInput.value = arc.reason || '';
        reasonInput.disabled = arc.saving;
        reasonInput.addEventListener('input', () => { arc.reason = reasonInput.value; });
        const confirmBtn = node('button', 'btn-cta', arc.saving ? '归档中…' : '确认归档');
        confirmBtn.type = 'button';
        confirmBtn.dataset.ruleArchiveConfirm = rec.key;
        confirmBtn.disabled = arc.saving;
        confirmBtn.addEventListener('click', () => void submitRuleArchive());
        const cancelArcBtn = node('button', 'btn-ghost', '取消');
        cancelArcBtn.type = 'button';
        cancelArcBtn.disabled = arc.saving;
        cancelArcBtn.addEventListener('click', () => {
          rulesModalState.archiving = null;
          renderRulesModalBody();
        });
        arcBar.append(reasonInput, confirmBtn, cancelArcBtn);
        card.append(arcBar);
        if (arc.feedback) card.append(node('div', 'form-feedback', arc.feedback));
      }

      listWrap.append(card);
    }
    if (rulesModalState.tab === 'archived' && list.length > visibleList.length) {
      const moreBtn = node('button', 'archived-more', '加载更多已归档规则（还有 ' + (list.length - visibleList.length) + ' 条）');
      moreBtn.type = 'button';
      moreBtn.addEventListener('click', () => {
        rulesModalState.archivedLimit = (rulesModalState.archivedLimit || 30) + 50;
        renderRulesModalBody();
      });
      listWrap.append(moreBtn);
    }
    frag.append(listWrap);
  }

  body.replaceChildren(frag);
}

async function loadProjectTriageIssues(projectId) {
  if (!projectId) return;
  triageModalState.projectId = projectId;
  triageModalState.loading = true;
  triageModalState.error = '';
  renderTriageModalBody();
  try {
    const res = await fetch('/api/projects/' + encodeURIComponent(projectId) + '/triage-issues');
    const payload = await res.json().catch(() => ({}));
    if (triageModalState.projectId !== projectId) return;
    if (!res.ok) {
      triageModalState.error = payload.error || ('加载失败 (HTTP ' + res.status + ')');
      triageModalState.data = null;
    } else {
      triageModalState.data = payload;
    }
  } catch (err) {
    if (triageModalState.projectId !== projectId) return;
    triageModalState.error = '网络异常：' + String(err?.message || err);
    triageModalState.data = null;
  } finally {
    if (triageModalState.projectId === projectId) {
      triageModalState.loading = false;
      renderTriageModalBody();
    }
  }
}

function renderTriageModalBody() {
  const body = $('triage-modal-body');
  if (!body) return;
  const frag = document.createDocumentFragment();
  if (!triageModalState.projectId) {
    frag.append(node('div', 'muted-note', '暂无可用项目。'));
    body.replaceChildren(frag);
    return;
  }
  if (triageModalState.loading && !triageModalState.data) {
    frag.append(node('div', 'muted-note', '正在加载待分诊缺陷队列…'));
    body.replaceChildren(frag);
    return;
  }
  if (triageModalState.error) {
    frag.append(node('div', 'form-feedback', triageModalState.error));
    body.replaceChildren(frag);
    return;
  }
  const issues = triageModalState.data?.issues || [];
  const canWrite = isInteractive();
  if (issues.length === 0) {
    frag.append(node('div', 'board-empty', '当前项目没有尚未建档的符合仓库规则开放 Issue。'));
    body.replaceChildren(frag);
    return;
  }
  const listWrap = node('div', 'triage-list');
  for (const issue of issues) {
    const card = node('div', 'triage-card');
    card.dataset.issueId = issue.id;
    const head = node('div', 'triage-head');
    const titleEl = node('div', 'triage-title', '#' + issue.number + ' ' + issue.title);
    head.append(titleEl);
    const btns = node('div', 'btn-row');
    if (issue.url) {
      const link = node('a', 'act-btn ghost', '查看 GitHub ↗');
      link.href = issue.url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      btns.append(link);
    }
    const sendBtn = node('button', 'act-btn primary', '交给协调者分诊');
    sendBtn.type = 'button';
    sendBtn.disabled = !canWrite;
    sendBtn.title = canWrite ? '带入该 Issue 编号打开指令窗口发给协调者' : '只读模式不可下达指令';
    sendBtn.addEventListener('click', () => {
      openModal('dispatch', {
        projectId: triageModalState.projectId,
        prefillText: '请分诊并评估 GitHub Issue #' + issue.number + '（' + issue.title + '）：\n' + (issue.url || issue.id),
      });
    });
    btns.append(sendBtn);
    head.append(btns);
    card.append(head);

    const metaParts = [
      issue.repository,
      issue.assignees?.length ? '指派：' + issue.assignees.join(', ') : '未指派',
      issue.updatedAt ? '更新于 ' + issue.updatedAt.slice(0, 10) : '',
    ].filter(Boolean);
    card.append(node('div', 'muted-note tnum', metaParts.join(' · ')));

    if ((issue.labels || []).length > 0) {
      const lRow = node('div', 'triage-labels');
      for (const lbl of issue.labels) {
        lRow.append(node('span', 'pill calm', lbl));
      }
      card.append(lRow);
    }
    listWrap.append(card);
  }
  frag.append(listWrap);
  body.replaceChildren(frag);
}

function cmdkEntries() {
  const list = [];
  const pending = actionableItemsList();
  if (pending.length > 0) {
    list.push({
      label: '⚡ 连续清空全部待办 (' + pending.length + ' 项)',
      sub: '快捷键',
      run: () => { closeAllModals(); startRapidClear(); },
    });
  }
  if (isInteractive() && (snapshot?.projects || []).length > 0) {
    list.push({
      label: '+ 下达新任务 / 向协调者发指令',
      sub: '操作',
      run: () => openModal('dispatch'),
    });
  }
  if ((snapshot?.projects || []).length > 0) {
    list.push({
      label: '管理项目热规则与参考备忘',
      sub: '配置',
      run: () => openModal('rules'),
    });
    list.push({
      label: '查看未分诊缺陷队列 (GitHub Issue)',
      sub: '分诊',
      run: () => openModal('triage'),
    });
  }
  list.push({
    label: viewMode === 'list' ? '切换到「状态看板」视图' : '切换到「状态分组清单」视图',
    sub: '视图',
    run: () => { closeAllModals(); viewMode = viewMode === 'list' ? 'board' : 'list'; renderAll(); },
  });
  list.push({
    label: '查看项目协调者健康与并发槽位负载',
    sub: '状态',
    run: () => openModal('coord'),
  });
  for (const tKey of THEME_ORDER) {
    list.push({
      label: '切换主题：' + THEME_LABELS[tKey],
      sub: theme === tKey ? '当前' : '主题',
      run: () => { closeAllModals(); setTheme(tKey); },
    });
  }
  for (const item of projectScopedItems()) {
    list.push({
      label: item.title,
      sub: item.supervisory.subLabel + (item.projectName ? ' · ' + item.projectName : ''),
      run: () => {
        closeAllModals();
        if (item.inlineAction) {
          viewMode = 'list';
          expandedItemId = item.id;
          renderAll();
        } else {
          openItemDrawer(item, 'overview');
        }
      },
    });
  }
  const q = cmdkQuery.trim().toLowerCase();
  if (!q) return list.slice(0, CMDK_RENDER_LIMIT);
  return list.filter(e => (e.label + ' ' + e.sub).toLowerCase().includes(q)).slice(0, CMDK_RENDER_LIMIT);
}

function renderCmdk() {
  const host = $('cmdk-list');
  if (!host) return;
  const entries = cmdkEntries();
  if (cmdkIndex >= entries.length) cmdkIndex = Math.max(0, entries.length - 1);
  const frag = document.createDocumentFragment();
  if (entries.length === 0) {
    frag.append(node('div', 'board-empty', '没有匹配的命令或任务'));
  } else {
    entries.forEach((entry, idx) => {
      const btn = node('button', 'cmdk-item' + (idx === cmdkIndex ? ' active' : ''));
      btn.type = 'button';
      btn.append(node('span', '', entry.label), node('span', 'cmdk-sub', entry.sub));
      btn.addEventListener('click', entry.run);
      frag.append(btn);
    });
  }
  host.replaceChildren(frag);
}

function startRapidClear() {
  const list = actionableItemsList();
  if (list.length === 0) {
    rapidClearMode = false;
    showToast('当前没有待处理的拍板、审批或异常阻塞项');
    renderAll();
    return;
  }
  rapidClearMode = true;
  viewMode = 'list';
  statusFilter = '';
  onlyPending = false;
  expandedItemId = list[0].id;
  renderAll();
  showToast('已进入连续清空模式：共 ' + list.length + ' 项待处理');
}

function renderAll(opts) {
  const fromPoll = Boolean(opts && opts.fromPoll);
  renderHealthAndTopbar();
  renderKpiStrip();
  renderToolbarControls();
  renderReceiptsStrip();
  renderCalmStrip();
  renderBoardHost(fromPoll);
  if (drawerTarget) renderDrawer(fromPoll);
  if (openModalName === 'coord') renderCoordModalBody(fromPoll);
}

async function refreshSnapshot(force) {
  if (polling && !force) return;
  polling = true;
  try {
    const headers = {};
    if (snapshotEtag && !force) headers['if-none-match'] = snapshotEtag;
    const response = await fetch('/api/snapshot?view=workbench', { headers });
    if (response.status === 304) {
      snapshotStale = false;
      noticeMessage = '';
      noticeRight = '';
      noticeIsError = false;
      const nowHeader = getHeaderValue(response.headers, 'x-dashboard-now');
      if (nowHeader && Number.isFinite(Number(nowHeader)) && snapshot) {
        snapshot.now = Number(nowHeader);
        snapshotReceivedAt = Date.now();
      }
      const hbSeenHeader = getHeaderValue(response.headers, 'x-dashboard-runtime-last-seen');
      if (hbSeenHeader && hbSeenHeader.trim() !== '' && Number.isFinite(Number(hbSeenHeader)) && snapshot && snapshot.runtime) {
        snapshot.runtime.lastSeenAt = Number(hbSeenHeader);
      }
      renderHealthAndTopbar();
      return;
    }
    if (!response.ok) {
      snapshotStale = true;
      noticeMessage = '快照拉取异常 (HTTP ' + response.status + ')，正在自动重试…';
      noticeRight = formatClock(Date.now());
      noticeIsError = true;
      renderHealthAndTopbar();
      return;
    }
    const nextEtag = getHeaderValue(response.headers, 'etag');
    const data = await response.json();
    snapshot = data;
    snapshotReceivedAt = Date.now();
    if (nextEtag) snapshotEtag = nextEtag;
    snapshotStale = false;
    noticeMessage = '';
    noticeRight = '';
    noticeIsError = false;
    rebuildIndexes();
    renderAll({ fromPoll: !force });
  } catch (err) {
    snapshotStale = true;
    noticeMessage = '无法连接到控制平面，正在重试…';
    noticeRight = formatClock(Date.now());
    noticeIsError = true;
    renderHealthAndTopbar();
  } finally {
    polling = false;
  }
}

function bindDrawerResize() {
  const handle = $('drawer-resize-handle');
  const drawer = $('detail-drawer');
  if (!handle || !drawer) return;

  handle.addEventListener('mousedown', ev => {
    if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
    closeEffortPopover();
    const startX = ev?.clientX || 0;
    const startW = typeof drawer.getBoundingClientRect === 'function' ? drawer.getBoundingClientRect().width : drawerWidth;
    setClass(handle, 'dragging', true);
    setClass(drawer, 'resizing', true);
    if (document.body) setClass(document.body, 'is-col-resizing', true);

    const onMove = moveEv => {
      const delta = startX - (moveEv?.clientX || 0);
      applyDrawerWidth(startW + delta, false);
    };
    const onUp = () => {
      setClass(handle, 'dragging', false);
      setClass(drawer, 'resizing', false);
      if (document.body) setClass(document.body, 'is-col-resizing', false);
      applyDrawerWidth(drawerWidth, true);
      if (drawerTarget) renderDrawer();
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
      }
    };
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    }
  });

  handle.addEventListener('dblclick', () => {
    applyDrawerWidth(defaultDrawerWidthPx(), true);
    if (drawerTarget) renderDrawer();
    showToast('已还原默认抽屉宽度');
  });

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('resize', () => {
      applyDrawerWidth(drawerWidth, false);
    });
  }
}

function bindEvents() {
  const projSel = $('project-filter');
  if (projSel) {
    projSel.addEventListener('change', () => {
      projectFilter = projSel.value || '';
      renderAll();
    });
  }

  const themeBtn = $('theme-btn');
  if (themeBtn) themeBtn.addEventListener('click', toggleTheme);

  const rapidBtn = $('rapid-clear-btn');
  if (rapidBtn) rapidBtn.addEventListener('click', startRapidClear);

  const dispBtn = $('open-dispatch-btn');
  if (dispBtn) dispBtn.addEventListener('click', () => openModal('dispatch'));

  const triageBtn = $('open-triage-btn');
  if (triageBtn) triageBtn.addEventListener('click', () => openModal('triage'));

  const rulesBtn = $('open-rules-btn');
  if (rulesBtn) rulesBtn.addEventListener('click', () => openModal('rules'));

  const coordBtn = $('open-coord-btn');
  if (coordBtn) coordBtn.addEventListener('click', () => openModal('coord'));

  const cmdkBtn = $('open-cmdk-btn');
  if (cmdkBtn) cmdkBtn.addEventListener('click', () => openModal('cmdk'));

  const searchInp = $('search-input');
  if (searchInp) {
    searchInp.addEventListener('input', () => {
      searchQuery = searchInp.value || '';
      renderAll();
    });
  }

  const kindSel = $('kind-select');
  if (kindSel) {
    kindSel.addEventListener('change', () => {
      kindFilter = kindSel.value || 'all';
      renderAll();
    });
  }

  const clearBtn = $('clear-filter-btn');
  if (clearBtn) {
    clearBtn.addEventListener('click', () => {
      statusFilter = '';
      kindFilter = 'all';
      onlyPending = false;
      searchQuery = '';
      if (searchInp) searchInp.value = '';
      if (kindSel) kindSel.value = 'all';
      renderAll();
    });
  }

  const onlyBtn = $('only-pending-btn');
  if (onlyBtn) {
    onlyBtn.addEventListener('click', () => {
      onlyPending = !onlyPending;
      if (onlyPending && statusFilter) statusFilter = '';
      renderAll();
    });
  }

  const listBtn = $('view-list-btn');
  if (listBtn) listBtn.addEventListener('click', () => { viewMode = 'list'; renderAll(); });
  const boardBtn = $('view-board-btn');
  if (boardBtn) boardBtn.addEventListener('click', () => { viewMode = 'board'; renderAll(); });

  const drMask = $('drawer-mask');
  if (drMask) drMask.addEventListener('click', closeDrawer);

  const modalMask = $('modal-mask');
  if (modalMask) modalMask.addEventListener('click', closeAllModals);

  const dClose = $('dispatch-close-btn');
  if (dClose) dClose.addEventListener('click', closeAllModals);
  const dCancel = $('dispatch-cancel-btn');
  if (dCancel) dCancel.addEventListener('click', closeAllModals);
  const dSubmit = $('dispatch-submit-btn');
  if (dSubmit) dSubmit.addEventListener('click', () => void submitDispatchModal());

  const cClose = $('coord-close-btn');
  if (cClose) cClose.addEventListener('click', closeAllModals);
  const cDone = $('coord-done-btn');
  if (cDone) cDone.addEventListener('click', closeAllModals);

  const rClose = $('rules-close-btn');
  if (rClose) rClose.addEventListener('click', closeAllModals);
  const rDone = $('rules-done-btn');
  if (rDone) rDone.addEventListener('click', closeAllModals);
  const rProjSel = $('rules-project-select');
  if (rProjSel) {
    rProjSel.addEventListener('change', () => {
      rulesModalState.editor = null;
      rulesModalState.archiving = null;
      void loadProjectRules(rProjSel.value);
    });
  }

  const tClose = $('triage-close-btn');
  if (tClose) tClose.addEventListener('click', closeAllModals);
  const tDone = $('triage-done-btn');
  if (tDone) tDone.addEventListener('click', closeAllModals);
  const tProjSel = $('triage-project-select');
  if (tProjSel) {
    tProjSel.addEventListener('change', () => {
      void loadProjectTriageIssues(tProjSel.value);
    });
  }

  const cmdkInp = $('cmdk-input');
  if (cmdkInp) {
    cmdkInp.addEventListener('input', () => {
      cmdkQuery = cmdkInp.value || '';
      cmdkIndex = 0;
      renderCmdk();
    });
    cmdkInp.addEventListener('keydown', ev => {
      const entries = cmdkEntries();
      if (ev.key === 'ArrowDown') {
        if (typeof ev.preventDefault === 'function') ev.preventDefault();
        if (entries.length) cmdkIndex = (cmdkIndex + 1) % entries.length;
        renderCmdk();
      } else if (ev.key === 'ArrowUp') {
        if (typeof ev.preventDefault === 'function') ev.preventDefault();
        if (entries.length) cmdkIndex = (cmdkIndex - 1 + entries.length) % entries.length;
        renderCmdk();
      } else if (ev.key === 'Enter') {
        if (typeof ev.preventDefault === 'function') ev.preventDefault();
        const chosen = entries[cmdkIndex];
        if (chosen) chosen.run();
      }
    });
  }

  bindDrawerResize();

  if (typeof document.addEventListener === 'function') {
    document.addEventListener('click', () => closeEffortPopover());
    document.addEventListener('keydown', ev => {
      if (!ev) return;
      if ((ev.metaKey || ev.ctrlKey) && String(ev.key || '').toLowerCase() === 'k') {
        if (typeof ev.preventDefault === 'function') ev.preventDefault();
        if (openModalName === 'cmdk') closeAllModals();
        else openModal('cmdk');
        return;
      }
      if (ev.key === 'Escape') {
        if (effortPopoverState) { closeEffortPopover(); return; }
        if (openModalName) { closeAllModals(); return; }
        if (drawerTarget) { closeDrawer(); return; }
        if (expandedItemId) { expandedItemId = null; rapidClearMode = false; renderAll(); }
      }
    });
  }
}

initTheme();
initDrawerWidth();
bindEvents();
void refreshSnapshot(true);
if (typeof window !== 'undefined' && typeof window.setInterval === 'function') {
  window.setInterval(() => {
    void refreshSnapshot(false);
  }, SNAPSHOT_POLL_MS);
}
`;
