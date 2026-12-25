import { dashboardControlPlaneScript } from './ui-control-plane-script.js';
import { dashboardBugToAutotestScript } from './ui-bug-to-autotest-script.js';

const baseDashboardScript = String.raw`
'use strict';

const $ = id => document.getElementById(id);

const OP_STATUS = {
  attention: { key: 'attention', rank: 5, label: '需人工介入', shortLabel: '人工介入' },
  failed:    { key: 'failed',    rank: 4, label: '执行失败',   shortLabel: '执行失败' },
  running:   { key: 'running',   rank: 3, label: '执行中',     shortLabel: '执行中' },
  idle:      { key: 'idle',      rank: 2, label: '空闲待命',   shortLabel: '空闲待命' },
  completed: { key: 'completed', rank: 1, label: '已交付/终止', shortLabel: '已归档' },
};

const RAW_TASK_LABELS = { pending: 'pending · 待启动', running: 'running · 执行中', idle: 'idle · 等待输入', paused: 'paused · 已暂停', failed: 'failed · 执行失败' };
const RAW_EXEC_LABELS = { unbound: 'unbound · 未启动', idle: 'idle · 空闲', running: 'running · 执行中', completed: 'completed · 本轮结束', interrupted: 'interrupted · 已中断', failed: 'failed · 执行失败', unknown: 'unknown · 未知' };
const RAW_COMP_LABELS = { open: 'open · 未正式结束', delivered: 'delivered · 已正式交付', terminated: 'terminated · 已明确终止' };

const READABLE_ARTIFACT_EXT_RE = /\.(?:md|markdown|txt|log|json|yaml|yml|diff|patch|csv|tsv)$/i;
const READABLE_IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|image)$/i;

const localCommandToken = (typeof document !== 'undefined' && typeof document.querySelector === 'function'
  ? document.querySelector('meta[name="agent-loop-local-token"]')?.getAttribute('content')
  : '') || '';
const isLocalWritable = Boolean(localCommandToken);

function commandFetch(url, options) {
  const opts = options ? { ...options } : {};
  const headers = {
    'Content-Type': 'application/json',
    'X-AgentLoop-Token': localCommandToken,
    ...(opts.headers || {}),
  };
  return fetch(url, { ...opts, headers });
}

function parseDeepLinkDecisionId() {
  const loc = typeof window !== 'undefined' && window.location
    ? window.location
    : (typeof location !== 'undefined' ? location : null);
  if (!loc) return null;
  const hash = String(loc.hash || '');
  const hashMatch = /^#decision=([^&]+)/.exec(hash);
  if (hashMatch && hashMatch[1]) {
    try { return decodeURIComponent(hashMatch[1]); } catch { return hashMatch[1]; }
  }
  const search = String(loc.search || '');
  const queryMatch = /[?&]decision=([^&]+)/.exec(search);
  if (queryMatch && queryMatch[1]) {
    try { return decodeURIComponent(queryMatch[1]); } catch { return queryMatch[1]; }
  }
  return null;
}

let snapshot = null;
let snapshotEtag = null;
let snapshotStale = false;
let snapshotReceivedAt = 0;
let polling = false;
let refreshQueued = false;

let viewMode = 'panorama';
let focusSelectedKey = null;
let controlStream = null;
let controlRefreshTimer = null;
let pendingDeepLinkDecisionId = parseDeepLinkDecisionId();
const fetchedDecisionCache = new Map();
const decisionDrafts = new Map();
const inFlightCommands = new Set();
let deliveryQueueCollapsed = false;
let deliveryActionSeq = 0;

let statusFilter = 'all';
let projectFilter = '';
let searchQuery = '';
let includeArchived = false;
let archiveDisclosureOpen = null;

let selectedEntity = null;
let drawerTab = 'live';
let streamFilter = 'all';

let selectedId = null;
let stream = null;
let lastSeq = '';
let entries = [];
let detail = null;
let selectionGeneration = 0;
let detailRetryAt = 0;
let detailRetryDelay = 1000;
let detailLoading = false;
let needsDetail = false;
let detailInvalidationVersion = 0;

let followingBottom = true;
let unreadLiveCount = 0;
let programmaticScroll = false;
const DETAIL_UNRENDERED = {};
let entriesRevision = 0;
let primaryRenderKey = null;
let focusInboxKey = null;
let timelineRenderKey = null;
let drawerHeaderKey = null;
let drawerTrustKey = null;
let drawerGuidanceKey = null;
let drawerTodoKey = null;
let drawerDirectChatKey = null;
let todoDockCollapsed = false;
let directChatExpanded = false;
const livePlanOverrides = new Map();
let drawerMemberKey = null;
let drawerTabsKey = null;
let streamFilterKey = null;
let decisionViewKey = null;
let businessOverviewKey = null;
let metaViewKey = null;
let detailRenderRef = DETAIL_UNRENDERED;
let toastTimer = null;

// Keyed incremental cache for live timeline rendering (prevents flickering and preserves scroll anchor)
let timelineCacheScope = '';
let timelineTurnNodes = new Map();
let timelineBlockNodes = new Map();

// Active artifact preview state
let artifactRequestSeq = 0;
let activeArtifactPath = '';

const disclosureState = new Map();
const workerExpandState = new Map();

// Workspace v3.2 state (theme, split panes, composer, ephemeral read-only side threads)
let themePreference = 'system';
let railUserOpen = null;
let rightInspectorOpen = false;
let rightInspectorTab = 'file';
let focusQueueUserOpen = true;
let debugPanelOpen = false;
let isSplitResizing = false;
let lastNarrowRail = false;
const SPLIT_STORAGE_KEY = 'agent-loop-split-layout-v1';
const SPLIT_CONSTRAINTS = {
  rail: { defaultWidth: 340, min: 260, max: 520, snapCollapse: 185, cssVar: '--rail-width', label: '左侧任务轨' },
  right: { defaultWidth: 368, min: 300, max: 600, snapCollapse: 210, cssVar: '--right-inspector-width', label: '右侧检视栏' },
  focusQueue: { defaultWidth: 324, min: 260, max: 480, snapCollapse: 185, cssVar: '--focus-queue-width', label: '专注连批队列' },
  centerMin: 480,
};
const splitPrefs = {
  rail: SPLIT_CONSTRAINTS.rail.defaultWidth,
  right: SPLIT_CONSTRAINTS.right.defaultWidth,
  focusQueue: SPLIT_CONSTRAINTS.focusQueue.defaultWidth,
};
const splitEffective = {
  rail: SPLIT_CONSTRAINTS.rail.defaultWidth,
  right: SPLIT_CONSTRAINTS.right.defaultWidth,
  focusQueue: SPLIT_CONSTRAINTS.focusQueue.defaultWidth,
  center: 800,
};
let composerDraft = '';
let composerTargetId = '';
let composerSending = false;
let composerInterruptCurrentTurn = false;
let composerRenderKey = null;
let cmdPaletteOpen = false;

const sideThreadsByScope = new Map();
const activeSideThreadByScope = new Map();
const sideDraftById = new Map();
const sideThreadsLoadedScopes = new Set();
const sideScopeFingerprint = new Map();
const sideLoadSeqByScope = new Map();
const sideLoadingScopes = new Set();
let sideRefreshTimer = null;
let sideSending = false;
let lastRenderedSideScope = '';
let lastSidePollAt = 0;

function resetTimelineCache() {
  timelineCacheScope = '';
  timelineTurnNodes = new Map();
  timelineBlockNodes = new Map();
}

function resetDrawerRenderKeys() {
  drawerHeaderKey = null;
  drawerTrustKey = null;
  drawerGuidanceKey = null;
  drawerTodoKey = null;
  drawerDirectChatKey = null;
  drawerMemberKey = null;
  drawerTabsKey = null;
  streamFilterKey = null;
  decisionViewKey = null;
  businessOverviewKey = null;
  metaViewKey = null;
  timelineRenderKey = null;
  detailRenderRef = DETAIL_UNRENDERED;
  resetTimelineCache();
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

function textNode(value) {
  const text = String(value ?? '');
  if (typeof document.createTextNode === 'function') return document.createTextNode(text);
  return node('span', '', text);
}

function stopProp(event) {
  if (event && typeof event.stopPropagation === 'function') event.stopPropagation();
}

function pad2(n) {
  return n < 10 ? '0' + n : String(n);
}

function formatExactTime(value) {
  if (value === null || value === undefined) return '时间未知';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '时间未知';
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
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
  if (diffSec < 60) return diffSec + '秒前';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return diffMin + '分钟前';
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return diffHr + '小时前';
  return Math.floor(diffHr / 24) + '天前';
}

function safeHttpUrl(url) {
  return typeof url === 'string' && /^https?:\/\//i.test(url) ? url : null;
}

function formatShortId(id) {
  const value = String(id || '').trim();
  if (value.length <= 24) return value;
  if (value.startsWith('business:')) {
    const hash = value.slice('business:'.length);
    if (hash.length > 12) return 'biz:' + hash.slice(0, 6) + '…' + hash.slice(-4);
  }
  return value.slice(0, 8) + '…' + value.slice(-4);
}

function showToast(message) {
  const el = $('toast');
  if (!el) return;
  el.textContent = message;
  setClass(el, 'show', true);
  if (toastTimer && typeof window.clearTimeout === 'function') window.clearTimeout(toastTimer);
  if (typeof window.setTimeout === 'function') {
    toastTimer = window.setTimeout(() => setClass(el, 'show', false), 2100);
  }
}

function copyText(text, successMessage) {
  const done = () => showToast(successMessage || '已复制到剪贴板');
  const nav = typeof navigator !== 'undefined' ? navigator : null;
  if (nav && nav.clipboard && typeof nav.clipboard.writeText === 'function') {
    nav.clipboard.writeText(String(text)).then(done).catch(() => showToast('复制失败'));
  } else {
    done();
  }
}

/* ==================== Sanitized Markdown Renderer & Reference Shortening ==================== */

function shortenGitHubLink(url, fallbackLabel) {
  const commentMatch = /^https?:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/(\d+)#issuecomment-(\d+)/i.exec(url);
  if (commentMatch) return '#' + commentMatch[2] + ' · 回执评论 ↗';
  const issueMatch = /^https?:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/(\d+)/i.exec(url);
  if (issueMatch) return '#' + issueMatch[2] + ' ↗';
  const prMatch = /^https?:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/i.exec(url);
  if (prMatch) return 'PR #' + prMatch[2] + ' ↗';
  const commitMatch = /^https?:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/commit\/([0-9a-f]{7,40})/i.exec(url);
  if (commitMatch) return commitMatch[2].slice(0, 7) + ' ↗';
  if (fallbackLabel && fallbackLabel.length <= 42 && !/^https?:\/\//i.test(fallbackLabel)) {
    return fallbackLabel + ' ↗';
  }
  try {
    const parsed = new URL(url);
    const shortPath = parsed.pathname.length > 26 ? parsed.pathname.slice(0, 24) + '…' : parsed.pathname;
    return parsed.hostname + shortPath + ' ↗';
  } catch {
    return (fallbackLabel || url).slice(0, 36) + ' ↗';
  }
}

function makeShaChip(sha, prefixLabel) {
  const fullSha = String(sha || '').trim();
  const shortSha = fullSha.slice(0, 7);
  const label = (prefixLabel ? prefixLabel + ' @ ' : '') + shortSha + ' ⧉';
  const btn = node('button', 'copy-chip md-inline-chip', label);
  btn.type = 'button';
  btn.title = '点击复制完整提交哈希：' + fullSha;
  btn.dataset.copySha = fullSha;
  btn.addEventListener('click', event => {
    stopProp(event);
    copyText(fullSha, '已复制完整提交哈希：' + fullSha);
  });
  return btn;
}

function makeExternalRefChip(url, customLabel) {
  const safe = safeHttpUrl(url);
  if (!safe) return textNode(customLabel || url || '');
  const label = shortenGitHubLink(safe, customLabel);
  const a = node('a', 'ext-chip md-inline-chip', label);
  a.href = safe;
  a.target = '_blank';
  a.rel = 'noreferrer';
  a.title = safe;
  a.addEventListener('click', event => stopProp(event));
  return a;
}

function stripFileUrl(rawRef) {
  const trimmed = String(rawRef || '').trim();
  if (!/^file:\/\//i.test(trimmed)) return trimmed;
  let stripped = trimmed.replace(/^file:\/\/\//i, '').replace(/^file:\/\//i, '');
  try { stripped = decodeURIComponent(stripped); } catch {}
  if (!/^[A-Za-z]:[\\/]/.test(stripped) && !stripped.startsWith('/')) {
    stripped = '/' + stripped;
  }
  return stripped;
}

function baseFileName(pathLike) {
  const normalized = String(pathLike || '').replace(/\\/g, '/').replace(/\/+$/, '');
  const idx = normalized.lastIndexOf('/');
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

function normalizeArtifactPathSlash(pathLike) {
  return String(pathLike || '').trim().replace(/\\/g, '/');
}

function toManagedRelCandidate(localPath) {
  const norm = normalizeArtifactPathSlash(localPath);
  if (!norm) return '';
  const normLower = norm.toLowerCase();
  const dataDir = normalizeArtifactPathSlash(snapshot?.dataDir || '').replace(/\/+$/, '');
  const dataDirLower = dataDir.toLowerCase();
  if (dataDirLower && (normLower.startsWith(dataDirLower + '/tasks/') || normLower.startsWith(dataDirLower + '/attachments/'))) {
    return norm.slice(dataDir.length + 1);
  }
  const trimmedLeading = norm.replace(/^\.\//, '').replace(/^\/+/, '');
  const trimmedLower = trimmedLeading.toLowerCase();
  if (/^tasks\/[^/]+/.test(trimmedLower) || /^attachments\/[^/]+/.test(trimmedLower)) {
    return trimmedLeading;
  }
  return '';
}

function normalizeArtifactDedupeKey(rawPath) {
  const local = stripFileUrl(rawPath);
  const rel = toManagedRelCandidate(local);
  return (rel || normalizeArtifactPathSlash(local)).toLowerCase();
}

function parentArtifactDir(pathLike) {
  const norm = normalizeArtifactPathSlash(pathLike).replace(/\/+$/, '');
  const idx = norm.lastIndexOf('/');
  return idx > 0 ? norm.slice(0, idx) : '';
}

function resolveRelativeArtifactPath(rawHref, baseArtifactDir) {
  const trimmed = String(rawHref || '').trim();
  if (!trimmed) return '';
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) && !/^file:/i.test(trimmed) && !/^[A-Za-z]:[\\/]/.test(trimmed)) {
    return '';
  }
  const local = stripFileUrl(trimmed);
  if (!local) return '';
  if (/^[A-Za-z]:[\\/]/.test(local) || local.startsWith('/')) return local;
  const relDirect = toManagedRelCandidate(local);
  if (relDirect) return relDirect;
  if (!baseArtifactDir) return local;
  const parts = (normalizeArtifactPathSlash(baseArtifactDir) + '/' + normalizeArtifactPathSlash(local)).split('/');
  const stack = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (!stack.length) return '';
      stack.pop();
    } else {
      stack.push(part);
    }
  }
  return stack.join('/');
}

function isLikelyManagedArtifactPath(localPath) {
  if (!READABLE_ARTIFACT_EXT_RE.test(localPath) && !READABLE_IMAGE_EXT_RE.test(localPath)) return false;
  return Boolean(toManagedRelCandidate(localPath));
}

function lookupArtifactInIndex(localPath, name, artifactIndex) {
  if (!artifactIndex) return null;
  const normLower = normalizeArtifactPathSlash(localPath).toLowerCase();
  const relLower = toManagedRelCandidate(localPath).toLowerCase();
  if (relLower && artifactIndex.has(relLower)) return artifactIndex.get(relLower);
  if (normLower && artifactIndex.has(normLower)) return artifactIndex.get(normLower);
  if (!/[\\/]/.test(localPath) && name && artifactIndex.has(name)) return artifactIndex.get(name);
  return null;
}

function makeArtifactChip(rawPath, displayName, artifactIndex) {
  const localPath = stripFileUrl(rawPath);
  const name = (displayName && !/^file:\/\//i.test(displayName) ? displayName : baseFileName(localPath)) || localPath;
  const known = lookupArtifactInIndex(localPath, name, artifactIndex);
  const readable = known ? Boolean(known.readable) : isLikelyManagedArtifactPath(localPath);
  const targetPath = known?.relativePath || known?.rawPath || toManagedRelCandidate(localPath) || localPath;

  if (readable) {
    const icon = READABLE_IMAGE_EXT_RE.test(targetPath) ? '🖼 ' : '📄 ';
    const btn = node('button', 'doc-chip md-inline-chip', icon + name);
    btn.type = 'button';
    btn.title = '只读预览产物：' + targetPath;
    btn.dataset.artifactPath = targetPath;
    btn.addEventListener('click', event => {
      stopProp(event);
      void openArtifactPreview(targetPath, name);
    });
    return btn;
  }

  const btn = node('button', 'copy-chip md-inline-chip', '📁 ' + name + ' ⧉');
  btn.type = 'button';
  btn.title = '复制本地路径：' + localPath;
  btn.dataset.copyPath = localPath;
  btn.addEventListener('click', event => {
    stopProp(event);
    copyText(localPath, '已复制路径：' + name);
  });
  return btn;
}

function closeArtifactSheet() {
  const sheet = $('artifact-sheet');
  if (sheet) sheet.hidden = true;
  const focusSheet = $('focus-artifact-sheet');
  if (focusSheet) focusSheet.hidden = true;
  const emptyHint = $('rinsp-file-empty');
  if (emptyHint) emptyHint.hidden = false;
  activeArtifactPath = '';
}

async function openArtifactPreview(targetPath, displayName) {
  const focusPane = $('focus-inbox-pane');
  const useFocusSheet = viewMode === 'focus' && focusPane && !focusPane.hidden && $('focus-artifact-sheet');
  const sheet = useFocusSheet ? $('focus-artifact-sheet') : $('artifact-sheet');
  const titleEl = useFocusSheet ? $('focus-artifact-title') : $('artifact-title');
  const pathEl = useFocusSheet ? $('focus-artifact-path') : $('artifact-path');
  const bodyEl = useFocusSheet ? $('focus-artifact-body') : $('artifact-body');
  if (!sheet || !bodyEl) {
    copyText(targetPath, '已复制产物路径');
    return;
  }
  const reqId = ++artifactRequestSeq;
  activeArtifactPath = targetPath;
  sheet.hidden = false;
  if (!useFocusSheet) {
    const emptyHint = $('rinsp-file-empty');
    if (emptyHint) emptyHint.hidden = true;
    if (typeof setRightInspector === 'function') setRightInspector('file', true);
  }
  if (titleEl) titleEl.textContent = displayName || baseFileName(targetPath);
  if (pathEl) pathEl.textContent = targetPath;
  bodyEl.scrollTop = 0;
  bodyEl.replaceChildren(node('div', 'empty-box', '正在只读加载产物内容…'));

  try {
    const response = await fetch('/api/artifacts?path=' + encodeURIComponent(targetPath));
    if (reqId !== artifactRequestSeq) return;
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      const msg = payload?.error || ('读取产物失败 · HTTP ' + response.status);
      const errWrap = node('div', 'kv-card');
      errWrap.append(
        node('div', 'kv-card-title', '无法只读预览该路径'),
        node('div', 'kv-source-body', msg + '。你可以点击上方「复制路径」在本地打开。'),
      );
      bodyEl.replaceChildren(errWrap);
      return;
    }
    if (titleEl && payload.name) titleEl.textContent = payload.name;
    if (pathEl && payload.relativePath) {
      activeArtifactPath = payload.relativePath;
      pathEl.textContent = payload.relativePath + (payload.truncated ? ' · 已截断至 256 KB' : '');
    }
    if (payload.kind === 'image') {
      const rawUrl = '/api/artifacts/raw?path=' + encodeURIComponent(payload.relativePath || targetPath);
      const wrap = node('div', 'artifact-image-wrap');
      const img = document.createElement('img');
      img.className = 'artifact-image-full';
      img.src = rawUrl;
      img.alt = payload.name || displayName || '图片预览';
      const bar = node('div', 'artifact-image-bar');
      const meta = node('span', 'mono tnum', (payload.mimeType || 'image') + (payload.sizeBytes ? ' · ' + formatAttachmentBytes(payload.sizeBytes) : ''));
      const openLink = document.createElement('a');
      openLink.className = 'doc-chip';
      openLink.href = rawUrl;
      openLink.target = '_blank';
      openLink.rel = 'noopener noreferrer';
      openLink.textContent = '新标签打开原图';
      bar.append(meta, openLink);
      img.addEventListener('error', () => {
        if (reqId !== artifactRequestSeq) return;
        const errWrap = node('div', 'kv-card');
        errWrap.append(
          node('div', 'kv-card-title', '原图渲染失败'),
          node('div', 'kv-source-body', '图片未能完成加载，请点击上方「新标签打开原图」或「复制路径」查看。'),
        );
        wrap.replaceChildren(bar, errWrap);
      });
      wrap.append(bar, img);
      bodyEl.scrollTop = 0;
      bodyEl.replaceChildren(wrap);
      return;
    }
    const mdWrap = node('div', 'md-body');
    mdWrap.append(renderSafeMarkdown(payload.content || '', {
      streaming: false,
      baseArtifactDir: parentArtifactDir(payload.relativePath || targetPath),
    }));
    bodyEl.scrollTop = 0;
    bodyEl.replaceChildren(mdWrap);
  } catch (error) {
    if (reqId !== artifactRequestSeq) return;
    bodyEl.replaceChildren(node('div', 'empty-box', '产物加载失败：' + (error?.message || String(error))));
  }
}

const openArtifact = openArtifactPreview;

function makeDecisionArtifactChip(rawPath) {
  const localPath = stripFileUrl(rawPath);
  const name = baseFileName(localPath) || localPath;
  if (READABLE_ARTIFACT_EXT_RE.test(localPath) || READABLE_IMAGE_EXT_RE.test(localPath)) {
    const icon = READABLE_IMAGE_EXT_RE.test(localPath) ? '🖼 ' : '📄 ';
    const btn = node('button', 'doc-chip md-inline-chip', icon + name);
    btn.type = 'button';
    btn.title = '只读预览产物：' + localPath;
    btn.dataset.artifactPath = localPath;
    btn.addEventListener('click', event => {
      stopProp(event);
      void openArtifact(localPath, name);
    });
    return btn;
  }
  const btn = node('button', 'copy-chip md-inline-chip', '📁 ' + name + ' ⧉');
  btn.type = 'button';
  btn.title = '复制产物路径：' + localPath;
  btn.dataset.copyPath = localPath;
  btn.addEventListener('click', event => {
    stopProp(event);
    copyText(localPath, '已复制路径：' + name);
  });
  return btn;
}

function sanitizeStreamingInline(text) {
  let out = text;
  // Gracefully hide dangling unclosed trailing inline delimiters while tokens are still streaming
  const boldTokens = out.match(/\*\*/g);
  if (boldTokens && boldTokens.length % 2 === 1) {
    const idx = out.lastIndexOf('**');
    out = out.slice(0, idx) + out.slice(idx + 2);
  }
  const tickTokens = out.match(/\x60/g);
  if (tickTokens && tickTokens.length % 2 === 1) {
    const idx = out.lastIndexOf('\x60');
    out = out.slice(0, idx) + out.slice(idx + 1);
  }
  // If a trailing markdown link "[label](partial-url" is still streaming, render its label cleanly without raw syntax jitter
  out = out.replace(/\[([^\]\n]+)\]\([^)\s]*$/, '$1');
  return out;
}

function appendInlineMarkdown(parent, rawText, options) {
  const streaming = Boolean(options?.streaming);
  const artifactIndex = options?.artifactIndex || null;
  const baseArtifactDir = options?.baseArtifactDir || '';
  const text = streaming ? sanitizeStreamingInline(rawText) : rawText;

  // Whitelisted inline token regex: bold, inline code, markdown links/images, bare GitHub/HTTP URLs, bare file:/// URLs, bare Windows artifact paths, 40-char git SHAs
  const tokenRe = /(\*\*[^*\n]+?\*\*)|(\x60[^\x60\n]+?\x60)|(!?\[([^\]\n]+)\]\(([^)\s]+)\))|(https?:\/\/[^\s<>()）"'\x60]+)|(file:\/\/\/[^\s<>()）"'\x60]+)|(\b[A-Za-z]:\\[^\s<>()）"'\x60]+\.(?:md|markdown|txt|log|json|yaml|yml|diff|patch|csv|tsv|png|jpe?g|gif|webp|image))|(\b[0-9a-f]{40}\b)/gi;
  let last = 0;
  let match;

  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > last) {
      parent.append(textNode(text.slice(last, match.index)));
    }
    if (match[1]) {
      const strong = node('strong', '');
      appendInlineMarkdown(strong, match[1].slice(2, -2), options);
      parent.append(strong);
    } else if (match[2]) {
      const inner = match[2].slice(1, -1);
      if (/^[0-9a-f]{40}$/i.test(inner)) {
        parent.append(makeShaChip(inner));
      } else if (/[\\/]/.test(inner) && !/^https?:\/\//i.test(inner)) {
        const resolvedCodePath = resolveRelativeArtifactPath(inner, baseArtifactDir);
        if (resolvedCodePath && isLikelyManagedArtifactPath(resolvedCodePath)) {
          parent.append(makeArtifactChip(resolvedCodePath, null, artifactIndex));
        } else {
          parent.append(node('code', '', inner));
        }
      } else {
        parent.append(node('code', '', inner));
      }
    } else if (match[3]) {
      const label = match[4];
      const href = match[5];
      if (/^file:\/\//i.test(href)) {
        parent.append(makeArtifactChip(href, label, artifactIndex));
      } else if (/^https?:\/\//i.test(href)) {
        parent.append(makeExternalRefChip(href, label));
      } else {
        const resolvedHref = resolveRelativeArtifactPath(href, baseArtifactDir);
        const knownHref = resolvedHref ? lookupArtifactInIndex(resolvedHref, baseFileName(resolvedHref), artifactIndex) : null;
        if (resolvedHref && (knownHref?.readable || isLikelyManagedArtifactPath(resolvedHref))) {
          parent.append(makeArtifactChip(resolvedHref, label, artifactIndex));
        } else {
          // Strip unsafe schemes such as javascript: or data:
          parent.append(textNode(label));
        }
      }
    } else if (match[6]) {
      let url = match[6];
      let trailing = '';
      while (/[.,;:!?。，；：！？]$/.test(url)) {
        trailing = url.slice(-1) + trailing;
        url = url.slice(0, -1);
      }
      parent.append(makeExternalRefChip(url));
      if (trailing) parent.append(textNode(trailing));
    } else if (match[7]) {
      let fileUrl = match[7];
      let trailing = '';
      while (/[.,;:!?。，；：！？]$/.test(fileUrl)) {
        trailing = fileUrl.slice(-1) + trailing;
        fileUrl = fileUrl.slice(0, -1);
      }
      parent.append(makeArtifactChip(fileUrl, null, artifactIndex));
      if (trailing) parent.append(textNode(trailing));
    } else if (match[8]) {
      const winPath = match[8];
      if (isLikelyManagedArtifactPath(winPath)) {
        parent.append(makeArtifactChip(winPath, null, artifactIndex));
      } else {
        parent.append(textNode(winPath));
      }
    } else if (match[9]) {
      parent.append(makeShaChip(match[9]));
    }
    last = tokenRe.lastIndex;
  }

  if (last < text.length) {
    parent.append(textNode(text.slice(last)));
  }
}

function renderSafeMarkdown(rawText, options) {
  const frag = document.createDocumentFragment();
  const normalized = String(rawText || '').replace(/\r\n/g, '\n');
  if (!normalized.trim()) return frag;

  const streaming = Boolean(options?.streaming);
  const lines = normalized.split('\n');
  let i = 0;

  const FENCE = '\x60\x60\x60';
  const isBlockBoundary = line => {
    const t = line.trim();
    return !t
      || t.startsWith(FENCE)
      || /^#{1,4}\s+/.test(t)
      || /^>\s?/.test(t)
      || /^\d+\.\s+/.test(t)
      || /^[-*]\s+/.test(t);
  };

  while (i < lines.length) {
    const trimmed = lines[i].trim();
    if (!trimmed) {
      i++;
      continue;
    }

    // Fenced code block (gracefully closes unclosed fence while streaming)
    if (trimmed.startsWith(FENCE)) {
      const codeLines = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith(FENCE)) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length && lines[i].trim().startsWith(FENCE)) i++;
      const pre = node('pre', '');
      pre.append(node('code', '', codeLines.join('\n')));
      frag.append(pre);
      continue;
    }

    // Headings (# .. ####) normalized to .md-h so drawer h2 stays visually dominant
    const headMatch = /^#{1,4}\s+(.+)$/.exec(trimmed);
    if (headMatch) {
      const h = node('div', 'md-h');
      appendInlineMarkdown(h, headMatch[1], options);
      frag.append(h);
      i++;
      continue;
    }

    // Blockquote
    if (/^>\s?/.test(trimmed)) {
      const bq = node('blockquote', '');
      const quoteLines = [];
      while (i < lines.length && /^>\s?/.test(lines[i].trim())) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ''));
        i++;
      }
      appendInlineMarkdown(bq, quoteLines.join('\n'), options);
      frag.append(bq);
      continue;
    }

    // Ordered list
    if (/^\d+\.\s+/.test(trimmed)) {
      const ol = node('ol', '');
      while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
        const li = node('li', '');
        const itemText = lines[i].trim().replace(/^\d+\.\s+/, '');
        const isLastLine = streaming && i === lines.length - 1;
        appendInlineMarkdown(li, itemText, isLastLine ? options : { ...options, streaming: false });
        ol.append(li);
        i++;
      }
      frag.append(ol);
      continue;
    }

    // Unordered list
    if (/^[-*]\s+/.test(trimmed)) {
      const ul = node('ul', '');
      while (i < lines.length && /^[-*]\s+/.test(lines[i].trim())) {
        const li = node('li', '');
        const itemText = lines[i].trim().replace(/^[-*]\s+/, '');
        const isLastLine = streaming && i === lines.length - 1;
        appendInlineMarkdown(li, itemText, isLastLine ? options : { ...options, streaming: false });
        ul.append(li);
        i++;
      }
      frag.append(ul);
      continue;
    }

    // Paragraph (preserve intentional single line breaks)
    const paraLines = [];
    while (i < lines.length && !isBlockBoundary(lines[i])) {
      paraLines.push(lines[i]);
      i++;
    }
    const p = node('p', '');
    for (let idx = 0; idx < paraLines.length; idx++) {
      if (idx > 0) p.append(node('br', ''));
      const isLastStreamingLine = streaming && i >= lines.length && idx === paraLines.length - 1;
      appendInlineMarkdown(p, paraLines[idx], isLastStreamingLine ? options : { ...options, streaming: false });
    }
    frag.append(p);
  }

  return frag;
}

function buildArtifactIndex(artifacts) {
  const index = new Map();
  for (const art of artifacts || []) {
    if (!art) continue;
    if (art.name && !index.has(art.name)) index.set(art.name, art);
    if (art.rawPath) {
      const normRaw = normalizeArtifactPathSlash(art.rawPath).toLowerCase();
      index.set(normRaw, art);
      const relFromRaw = toManagedRelCandidate(art.rawPath).toLowerCase();
      if (relFromRaw) index.set(relFromRaw, art);
    }
    if (art.relativePath) {
      index.set(normalizeArtifactPathSlash(art.relativePath).toLowerCase(), art);
    }
  }
  return index;
}

/* ==================== Snapshot & Domain Accessors ==================== */

function allTasks() {
  if (!snapshot) return [];
  const map = new Map();
  for (const task of snapshot.tasks || []) map.set(task.id, task);
  for (const project of snapshot.projects || []) {
    for (const task of project.tasks || []) map.set(task.id, task);
  }
  return [...map.values()];
}

function taskMap() {
  const map = new Map();
  for (const task of allTasks()) map.set(task.id, task);
  return map;
}

function projectById(id) {
  if (!snapshot || !id) return null;
  return (snapshot.projects || []).find(project => project.id === id) || null;
}

function projectName(id) {
  return projectById(id)?.name || '未关联项目';
}

function businessTasksList() {
  return snapshot?.businessTasks || [];
}

function businessById(id) {
  return businessTasksList().find(item => item.id === id) || null;
}

function businessForWorker(workerId) {
  return businessTasksList().find(item => (item.workers || []).some(worker => worker.id === workerId)) || null;
}

function businessSourceLabel(source) {
  if (!source) return '业务任务';
  if (source.kind === 'issue') return 'GitHub · ' + source.repository + '#' + source.number;
  if (source.kind === 'manual') return '原始请求 · ' + formatShortId(source.messageId);
  if (source.kind === 'received-goal') return '协作目标 · ' + formatShortId(source.inputId);
  return '协调者目标 · ' + source.key + ' v' + source.version;
}

function businessSourceText(source) {
  if (!source) return '';
  if (source.kind === 'issue') return source.title;
  return source.text || '';
}

function displayShortTitle(entity) {
  if (entity?.display?.shortTitle) return entity.display.shortTitle;
  if (entity?.displayTitle) return entity.displayTitle;
  return entity?.title || entity?.id || '';
}

function displayFullTitle(entity) {
  if (entity?.display?.displayTitle) return entity.display.displayTitle;
  if (entity?.displayTitle) return entity.displayTitle;
  return entity?.title || entity?.id || '';
}

function formatStallDuration(ms) {
  const safe = Math.max(0, Math.floor(Number(ms) || 0));
  if (safe < 60000) return Math.max(1, Math.floor(safe / 1000)) + 's';
  const mins = Math.floor(safe / 60000);
  if (mins < 60) return mins + 'm';
  const hours = Math.floor(mins / 60);
  const rem = mins % 60;
  return rem > 0 ? (hours + 'h' + rem + 'm') : (hours + 'h');
}

function buildStallBadge(stall) {
  if (!stall) return null;
  const cls = stall.level === 'hard_warn'
    ? 'stall-badge stall-hard'
    : stall.level === 'interrupted'
      ? 'stall-badge stall-interrupted'
      : 'stall-badge stall-warn';
  const dur = stall.idleMs ? (' ' + formatStallDuration(stall.idleMs)) : '';
  const icon = stall.level === 'hard_warn' ? '⛔' : stall.level === 'interrupted' ? '⏸' : '⚠';
  const badge = node('span', cls, icon + ' ' + (stall.label || '疑似卡顿') + dur);
  const toolPart = stall.stuckTool?.label ? (' · 工具：' + stall.stuckTool.label) : '';
  badge.title = (stall.detail || stall.label || '看门狗卡顿提醒') + toolPart;
  return badge;
}

function displayRefKey(entity) {
  return entity?.display?.refKey || null;
}

function fallbackActorOperational(actor) {
  if (actor && actor.operational) return actor.operational;
  const requests = actor?.requests || [];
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
  const reason = (actor?.reason || '').trim();
  if (actor?.status === 'paused' && reason) {
    return {
      status: 'attention',
      subLabel: '等待人工处理',
      rank: 5,
      guidance: { kind: 'unsupported', headline: '需人工介入 · 等待人工处理', prompt: reason, destinations: [] },
    };
  }
  if (actor?.status === 'failed' || actor?.executionStatus === 'failed') {
    const attempts = actor?.recovery?.attempts || 0;
    const sub = attempts > 0 ? '已重试 ' + attempts + ' 次' : '执行异常';
    return {
      status: 'failed',
      subLabel: sub,
      rank: 4,
      guidance: { kind: 'failed', headline: '执行失败 · ' + sub, prompt: actor?.recovery?.lastError || reason || '执行异常，已停止自动恢复', destinations: [] },
    };
  }
  if (actor?.status === 'running' || actor?.executionStatus === 'running') {
    return { status: 'running', subLabel: '推进中', rank: 3, guidance: null };
  }
  const comp = actor?.formalCompletion || (actor?.lifecycle?.kind === 'completed' ? actor.lifecycle.outcome : 'open');
  if (comp === 'delivered' || comp === 'terminated') {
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
  if (biz?.openDecision) {
    const pres = getDecisionPresentation(biz.openDecision);
    return { status: 'attention', subLabel: pres.stageLabel || decisionKindLabel(biz.openDecision), rank: 5, counts, note: pres.list.lead };
  }
  if (!top) return { status: 'idle', subLabel: '待派发', rank: 2, counts, note: '尚未委派 Worker' };
  if (top.status === 'completed') {
    const currentWorkers = (biz?.workers || []).filter(w => w.assignedInCurrentCycle !== false);
    if ((biz?.workers || []).length > 0 && currentWorkers.length === 0) {
      return { status: 'idle', subLabel: '待重新派发', rank: 2, counts, note: '任务已重新激活，等待派发新一轮实施任务' };
    }
    if (biz?.deliveryState === 'dispatched') {
      return { status: 'idle', subLabel: '合批交付中', rank: 2, counts, note: '已进入合批验收 / PR 流程，等待合入归档' };
    }
    const isDeliveryReady = biz?.deliveryState === 'queued'
      || currentWorkers.some(w => w.formalCompletion === 'delivered' && w.deliveryReady === true);
    if (!isDeliveryReady) {
      return { status: 'idle', subLabel: '阶段性收口', rank: 2, counts, note: '子任务已阶段性结项，尚未进入待合批交付' };
    }
    return { status: 'idle', subLabel: '待验收归档', rank: 2, counts, note: '子 Worker 已完工，待协调者确认归档' };
  }
  return { status: top.status, subLabel: top.subLabel, rank: top.rank, counts, note: '' };
}

function executionRouteLabel(execution) {
  if (!execution) return '';
  return execution.node && execution.node !== 'local' ? execution.backend + '@' + execution.node : execution.backend;
}

function executionIdentityText(execution) {
  if (!execution) return '';
  const route = executionRouteLabel(execution);
  const effort = execution.reasoningEffort ? ' (' + execution.reasoningEffort + ')' : '';
  return route + ' · ' + execution.model + effort;
}

function resolveWorkerNodeInfo(actor) {
  if (!actor) return null;
  if (actor.role === 'coordinator') return null;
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
  const backend = actor.threadBackend || actor.execution?.backend || '';
  const summary = isRemote
    ? (normalizedNode + ' (远端主机) · ' + sourceLabel)
    : ('本机 (local) · ' + sourceLabel);
  const tooltip = '运行节点：' + summary + (backend ? ' · ' + backend : '');
  return { node: normalizedNode, isRemote, label, source, sourceLabel, backend, summary, tooltip };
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

function applyNodeBadgeElement(el, nodeInfo) {
  if (!el) return;
  if (nodeInfo) {
    el.hidden = false;
    el.className = 'node-badge ' + (nodeInfo.isRemote ? 'node-badge-remote' : 'node-badge-local');
    el.textContent = nodeInfo.label;
    el.title = nodeInfo.tooltip;
    el.dataset.node = nodeInfo.node;
    el.dataset.nodeKind = nodeInfo.isRemote ? 'remote' : 'local';
    el.dataset.nodeSource = nodeInfo.source;
    if (typeof el.setAttribute === 'function') el.setAttribute('aria-label', nodeInfo.tooltip);
  } else {
    el.hidden = true;
    el.className = 'node-badge';
    el.textContent = '';
    el.title = '';
    delete el.dataset.node;
    delete el.dataset.nodeKind;
    delete el.dataset.nodeSource;
    if (typeof el.removeAttribute === 'function') el.removeAttribute('aria-label');
  }
}

function collectRemoteWorkerNodes(workers, tasksById) {
  const rows = (workers || []).map(row => (tasksById && row?.id ? tasksById.get(row.id) : null) || row);
  const openRows = rows.filter(row => row && row.formalCompletion === 'open');
  const pool = openRows.length > 0 ? openRows : rows.filter(row => row && row.formalCompletion !== 'terminated');
  const source = pool.length > 0 ? pool : rows.slice(-1);
  const seen = new Set();
  const result = [];
  for (const full of source) {
    const info = resolveWorkerNodeInfo(full);
    if (info && info.isRemote && !seen.has(info.node)) {
      seen.add(info.node);
      result.push(info);
    }
  }
  return result;
}

function openDecisionsList() {
  return snapshot?.openDecisions || [];
}

function recentDecisionsList() {
  return snapshot?.recentDecisions || [];
}

function pendingNativeApprovalsList() {
  return snapshot?.pendingNativeApprovals || [];
}

const DECISION_CATEGORY_LABELS = {
  product_rule_conflict: '产品规则冲突',
  scope_or_contract: '范围与契约',
  technical_plan: '技术方案',
  merge_gate: '合并把关',
  operational_blocker: '运行阻塞',
  general: '常规确认',
};

const DECISION_RISK_KIND_LABELS = {
  side_effect: '外部副作用',
  risk: '待决风险',
  blocker: '阻塞项',
  open_question: '待澄清',
};

const DECISION_VERIFICATION_STATUS_LABELS = {
  pass: '通过',
  fail: '失败',
  warn: '警告',
  skip: '跳过',
  pending: '待跑',
};

const LEGACY_ESCALATION_PREFIX_RE = /^\s*(?:\*\*)?【自动档升级原因】(?:\*\*)?\s*([^\r\n]+)(?:\r?\n\s*\r?\n|\r?\n|$)/;
const PRODUCT_RULE_CONFLICT_RE = /第\s*[23]\s*级|产品规则冲突|产品定义冲突|核心产品.*冲突|规则冲突|口径冲突|规格分歧|产品契约|冲突级别|AND\s*vs\s*OR/i;
const RECOMMENDATION_MARKER_RE = /\s*[（(\[【]\s*推荐\s*[）)\]】]/g;
const LEGACY_TIER_BOILERPLATE_RE = /(?:判定)?命中(?:产品[\/、]?(?:业务)?规则边界)?第\s*[123]\s*级(?:核心)?(?:产品规则冲突|产品定义冲突|规则冲突)?/g;
const DECISION_URL_RE = /https?:\/\/\S+/gi;
const DECISION_COMMIT_HASH_RE = /\b(?=[0-9a-f]{7,40}\b)(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/g;
const DECISION_TEST_ID_RE = /\b[A-Z]\d{5,6}\b/g;
const DECISION_TEST_NAME_RE = /\b[A-Z][A-Za-z0-9_]{2,}Tests?\b/g;
const DECISION_PASCAL_SYMBOL_RE = /\b[A-Z][a-z0-9]+(?:[A-Z][A-Za-z0-9]*)+\b/g;
const DECISION_CAMEL_SYMBOL_RE = /\b[a-z][a-z0-9]+(?:[A-Z][A-Za-z0-9]*)+\b/g;
const DECISION_RULE_TIER_EXTRACT_RE = /第\s*[23]\s*级[^，。；：\n（(]*/g;
const DECISION_HANDLE_SUFFIX_RE = /From[A-Z]{2,}$/;
const DECISION_CHINESE_PAREN_HANDLE_RE = /[\u4e00-\u9fff]{2,6}\s*[（(]\s*([A-Za-z][A-Za-z0-9_-]*)\s*[）)]/g;
const DECISION_CODE_SUFFIX_RE = /(?:Tests?|Criterion|Manager|Service|Handler|Store|Repo|Client|Server|Controller|View|Model|Schema|Error|Utils?|Helper|Config|Parser|Builder|Factory|Adapter|Plugin|Component|Dialog|Modal|Card|Drawer|Panel|Page|Hook|Tools?|Reader|Writer|Runtime|Channel)$/i;
const DECISION_NON_SYMBOL_PROPER_NOUNS = new Set([
  'OpenTest',
  'AutoTest',
  'GitHub',
  'CardKit',
  'WebSocket',
  'TypeScript',
  'JavaScript',
  'AgentLoop',
  'Feishu',
]);

function decisionKindLabel(decision) {
  if (!decision) return '方案拍板';
  if (decision.kind === 'question') return '业务追问';
  if (decision.reviewStage === 'merge') return '合并把关';
  if (decision.reviewStage === 'scope') return '范围变更';
  return '方案拍板';
}

function stripEmphasisAndEscapes(text) {
  return text
    .replace(/(?<!\\)\*\*\*([^\s*](?:[^*\n]*?[^\s*])?)(?<!\\)\*\*\*/g, '$1')
    .replace(/(?<!\\)\*\*(?!\s)((?:(?!\*\*).)+?)(?<!\s)(?<!\\)\*\*/g, '$1')
    .replace(/(?<![A-Za-z0-9_\\])__(?!\s)((?:(?!__).)+?)(?<!\s)(?<!\\)__(?![A-Za-z0-9_])/g, '$1')
    .replace(/(?<!\\)~~(?!\s)((?:(?!~~).)+?)(?<!\s)(?<!\\)~~/g, '$1')
    .replace(/(?<!\\)\*([^\s*](?:[^*\n]*?[^\s*])?)(?<!\\)\*/g, '$1')
    .replace(/(?<![A-Za-z0-9_\\])_([^\s_](?:[^_\n]*?[^\s_])?)(?<!\\)_(?![A-Za-z0-9_])/g, '$1')
    .replace(/\\([\\*\x60_{}[\]()#+\-.!~|<>])/g, '$1');
}

function stripPlainMd(raw) {
  let text = String(raw || '').replace(/\r\n?/g, '\n');
  text = text.replace(/^[ \t]*(?:\x60{3,}|~{3,})[^\n]*$/gm, '');
  text = text.replace(/^[ \t]*(?:-[ \t]*){3,}$|^[ \t]*(?:\*[ \t]*){3,}$|^[ \t]*(?:_[ \t]*){3,}$/gm, '');
  text = text.replace(/^[ \t]*(?:>[ \t]*)+/gm, '');
  text = text.replace(/^[ \t]*#{1,6}[ \t]+/gm, '').replace(/^[ \t]*#{1,6}[ \t]*$/gm, '');
  text = text.replace(/^[ \t]*(?:[-*+]|\d+[.)])[ \t]+/gm, '');
  text = text.replace(/^[ \t]*\[(?: |x|X)\][ \t]+/gm, '');
  text = text.replace(/<\/?font\b[^>]*>/gi, '');
  text = text.replace(/(?<!\\)!\[([^\]]*)\]\((?:[^()\r\n]|\([^()\r\n]*\))*\)/g, '$1');
  text = text.replace(/(?<!\\)\[([^\]]+)\]\((?:[^()\r\n]|\([^()\r\n]*\))*\)/g, '$1');
  const parts = [];
  const codeRe = /(?<!\\)(\x60+)([^\x60]+?)(?<!\\)\1/g;
  let last = 0;
  let m;
  while ((m = codeRe.exec(text)) !== null) {
    if (m.index > last) parts.push(stripEmphasisAndEscapes(text.slice(last, m.index)));
    parts.push(m[2]);
    last = m.index + m[0].length;
  }
  if (last < text.length) parts.push(stripEmphasisAndEscapes(text.slice(last)));
  return parts.join('').replace(/\s+/g, ' ').trim();
}

function extractLegacyEsc(summary) {
  const raw = String(summary || '');
  const m = LEGACY_ESCALATION_PREFIX_RE.exec(raw);
  if (!m) return { escalationReason: null, body: raw.trim() };
  const reason = m[1].trim();
  const body = raw.slice(m[0].length).trim();
  return { escalationReason: reason || null, body };
}

function firstSentence(raw) {
  const plain = stripPlainMd(raw);
  if (!plain) return '';
  const m = /^[\s\S]*?(?:[。！？]|[.!?](?=\s|$))/.exec(plain);
  return (m ? m[0] : plain).trim();
}

function normalizeComparableText(text) {
  return stripPlainMd(text)
    .toLowerCase()
    .replace(/[\s,.;:!?'"\x60()（）[\]【】「」\-_—–·/\\，。；：！？、#]+/g, '');
}

function characterBigrams(text) {
  const bigrams = new Set();
  for (let i = 0; i < text.length - 1; i++) {
    bigrams.add(text.slice(i, i + 2));
  }
  return bigrams;
}

function isRedundantText(candidate, reference) {
  const normCandidate = normalizeComparableText(candidate);
  const normReference = normalizeComparableText(reference);
  if (!normCandidate || !normReference) return false;
  if (normCandidate === normReference) return true;
  if (normCandidate.length >= 8 && normReference.length >= 8) {
    const shorter = Math.min(normCandidate.length, normReference.length);
    const longer = Math.max(normCandidate.length, normReference.length);
    if (shorter / longer >= 0.75 && (normCandidate.includes(normReference) || normReference.includes(normCandidate))) {
      return true;
    }
  }
  if (normCandidate.length >= 12 && normReference.length >= 12) {
    const shorter = Math.min(normCandidate.length, normReference.length);
    const longer = Math.max(normCandidate.length, normReference.length);
    const bigramsA = characterBigrams(normCandidate);
    const bigramsB = characterBigrams(normReference);
    let intersection = 0;
    for (const gram of bigramsA) {
      if (bigramsB.has(gram)) intersection++;
    }
    const union = bigramsA.size + bigramsB.size - intersection;
    const minSize = Math.min(bigramsA.size, bigramsB.size);
    const jaccard = union > 0 ? intersection / union : 0;
    const overlap = minSize > 0 ? intersection / minSize : 0;
    if (jaccard >= 0.65 || (shorter / longer >= 0.6 && overlap >= 0.78)) {
      return true;
    }
  }
  return false;
}

function stripRecommendationSuffix(title) {
  return String(title || '')
    .replace(RECOMMENDATION_MARKER_RE, '')
    .replace(/\s*[:：]\s*(?=[:：])/g, '：')
    .replace(/\s+/g, ' ')
    .trim();
}

function inferDecisionCategory(decision) {
  if (decision?.brief?.category) return decision.brief.category;
  const brief = decision?.brief && typeof decision.brief === 'object' ? decision.brief : null;
  const corpus = [
    decision?.title || '',
    brief?.headline || '',
    decision?.summary || '',
    decision?.escalationReason || '',
    ...(Array.isArray(brief?.facts) ? brief.facts : []).map(f => (f?.label || '') + ' ' + (f?.value || '')),
    ...(Array.isArray(brief?.risks) ? brief.risks : []).map(r => r?.text || ''),
  ].map(part => stripPlainMd(part)).join(' ');
  if (PRODUCT_RULE_CONFLICT_RE.test(corpus)) return 'product_rule_conflict';
  if (decision?.kind === 'review') {
    if (decision.reviewStage === 'merge') return 'merge_gate';
    if (decision.reviewStage === 'scope') return 'scope_or_contract';
    return 'technical_plan';
  }
  return 'general';
}

function deriveCognitiveForcing(category) {
  const active = category === 'product_rule_conflict';
  return {
    active,
    category,
    categoryLabel: DECISION_CATEGORY_LABELS[category] || '常规确认',
    suppressDefaultSelection: active,
    suppressListQuickReply: active,
    collapseRecommendation: active,
    reason: active
      ? '涉及产品规则或口径分歧：已关闭默认勾选与一键推荐答复，请先中性对比现象、根因与双方案代价，再按需展开代理推荐意见。'
      : null,
  };
}

function pushUniqueToken(target, seen, value) {
  const clean = String(value || '').trim();
  if (!clean || seen.has(clean)) return;
  seen.add(clean);
  target.push(clean);
}

function extractLegacyAuditSignals(decision, escalationReason) {
  const brief = decision?.brief && typeof decision.brief === 'object' ? decision.brief : null;
  const chunks = [
    decision?.title || '',
    escalationReason || '',
    decision?.summary || '',
    brief?.headline || '',
    ...(Array.isArray(brief?.facts) ? brief.facts : []).map(f => (f?.label || '') + ' ' + (f?.value || '')),
    ...(Array.isArray(brief?.changes) ? brief.changes : []).map(c => c?.text || ''),
    ...(Array.isArray(brief?.risks) ? brief.risks : []).map(r => r?.text || ''),
  ]
    .map(part => stripPlainMd(part).replace(DECISION_URL_RE, ' '))
    .filter(Boolean);

  let escalationTier = null;
  const codeSymbols = [];
  const commitHashes = [];
  const testNames = [];
  const seenCode = new Set();
  const seenHashes = new Set();
  const seenTests = new Set();

  for (const chunk of chunks) {
    const excludedHandles = new Set();
    for (const match of chunk.matchAll(DECISION_CHINESE_PAREN_HANDLE_RE)) {
      const candidate = match[1];
      if (candidate && !DECISION_CODE_SUFFIX_RE.test(candidate)) {
        excludedHandles.add(candidate);
      }
    }
    const isExcluded = (token, matchIndex) => {
      if (DECISION_NON_SYMBOL_PROPER_NOUNS.has(token) || seenTests.has(token)) return true;
      if (DECISION_HANDLE_SUFFIX_RE.test(token) || excludedHandles.has(token)) return true;
      if (matchIndex !== undefined && matchIndex > 0 && chunk[matchIndex - 1] === '@') return true;
      return false;
    };
    for (const match of chunk.matchAll(DECISION_RULE_TIER_EXTRACT_RE)) {
      const tier = match[0].replace(/\s+/g, ' ').trim();
      if (tier && (!escalationTier || tier.length > escalationTier.length)) escalationTier = tier;
    }
    for (const match of chunk.matchAll(DECISION_COMMIT_HASH_RE)) {
      pushUniqueToken(commitHashes, seenHashes, match[0]);
    }
    for (const match of chunk.matchAll(DECISION_TEST_ID_RE)) {
      pushUniqueToken(testNames, seenTests, match[0]);
    }
    for (const match of chunk.matchAll(DECISION_TEST_NAME_RE)) {
      if (!isExcluded(match[0], match.index)) pushUniqueToken(testNames, seenTests, match[0]);
    }
    for (const match of chunk.matchAll(DECISION_PASCAL_SYMBOL_RE)) {
      if (!isExcluded(match[0], match.index)) pushUniqueToken(codeSymbols, seenCode, match[0]);
    }
    for (const match of chunk.matchAll(DECISION_CAMEL_SYMBOL_RE)) {
      if (!isExcluded(match[0], match.index)) pushUniqueToken(codeSymbols, seenCode, match[0]);
    }
  }
  return { escalationTier, codeSymbols, commitHashes, testNames };
}

function cleanLegacyPhenomenon(raw) {
  const stripped = String(raw || '')
    .replace(LEGACY_TIER_BOILERPLATE_RE, '')
    .replace(/^[\s，,；;：:]+/, '')
    .replace(/\s+/g, ' ')
    .trim();
  return stripped.length >= 6 ? stripped : String(raw || '');
}

function dedupePlainList(items, references) {
  const out = [];
  for (const raw of (Array.isArray(items) ? items : [])) {
    const clean = stripPlainMd(raw);
    if (!clean) continue;
    if (references.some(ref => isRedundantText(clean, ref))) continue;
    if (out.some(existing => isRedundantText(clean, existing))) continue;
    out.push(clean);
  }
  return out;
}

function formatEvidenceSnapshotLabel(raw) {
  if (typeof raw === 'number') {
    const d = new Date(raw);
    return {
      evidenceSnapshotAt: Number.isFinite(raw) ? raw : null,
      evidenceSnapshotLabel: Number.isFinite(d.getTime()) ? d.toISOString().replace('T', ' ').slice(0, 16) + ' UTC' : null,
    };
  }
  const clean = String(raw || '').trim();
  const parsed = Date.parse(clean);
  if (Number.isFinite(parsed)) {
    return {
      evidenceSnapshotAt: parsed,
      evidenceSnapshotLabel: new Date(parsed).toISOString().replace('T', ' ').slice(0, 16) + ' UTC',
    };
  }
  return { evidenceSnapshotAt: null, evidenceSnapshotLabel: clean || null };
}

function resolveDecisionStatusTone(decision) {
  if (!decision || decision.status === 'open') return 'warn';
  if (decision.status === 'resolved') {
    return decision.resolutionAction === 'reject' ? 'muted' : 'ok';
  }
  return 'muted';
}

function getDecisionPresentation(decision) {
  if (decision?.presentation?.list && decision?.presentation?.detail?.sbar && decision?.presentation?.detail?.auditDrawer) {
    return decision.presentation;
  }
  const dec = decision || {};
  const title = stripPlainMd(dec.title || '');
  const stageLabel = decisionKindLabel(dec);
  const category = inferDecisionCategory(dec);
  const cognitiveForcing = deriveCognitiveForcing(category);
  const brief = dec.brief && typeof dec.brief === 'object' ? dec.brief : null;
  const isLegacy = brief === null;
  const legacy = isLegacy ? extractLegacyEsc(dec.summary || '') : null;
  const rawEscalation = dec.escalationReason != null ? dec.escalationReason : (legacy ? legacy.escalationReason : null);
  const strippedEscalation = rawEscalation != null ? stripPlainMd(rawEscalation) : '';
  const escalationReason = strippedEscalation || null;
  const legacyBody = isLegacy && legacy && legacy.body ? legacy.body : null;
  const explicitHeadline = brief?.headline ? stripPlainMd(brief.headline) : '';
  const explicitSituation = brief?.situation?.observedPhenomenon ? stripPlainMd(brief.situation.observedPhenomenon) : '';
  const headline = brief
    ? (explicitHeadline || explicitSituation || title)
    : (firstSentence(legacyBody || '') || title);
  const recommendation = String(dec.recommendation || '').trim();
  const shortRecommendation = recommendation ? firstSentence(recommendation) : '';
  const recommendedOptionId = brief?.recommendedOptionId ?? null;
  const isStructured = Boolean(brief?.situation || brief?.contrastiveRootCause || brief?.ibis);

  let observedPhenomenon = '';
  let scenarioCues = [];
  let businessContext = null;
  if (brief?.situation) {
    const rawObs = stripPlainMd(brief.situation.observedPhenomenon || '');
    const obsDupTitle = isRedundantText(rawObs, title);
    scenarioCues = dedupePlainList(
      brief.situation.scenarioCues || [],
      obsDupTitle ? [title] : [title, rawObs].filter(Boolean),
    );
    if (brief.situation.businessContext) {
      const rawCtx = stripPlainMd(brief.situation.businessContext);
      const refs = [title, obsDupTitle ? '' : rawObs, ...scenarioCues].filter(Boolean);
      businessContext = rawCtx && !refs.some(ref => isRedundantText(rawCtx, ref)) ? rawCtx : null;
    }
    observedPhenomenon = !obsDupTitle || (scenarioCues.length === 0 && !businessContext) ? rawObs : '';
  } else {
    const cleaned = cleanLegacyPhenomenon(headline);
    observedPhenomenon = isRedundantText(cleaned, title) ? '' : cleaned;
  }

  const contrastiveRootCause = brief?.contrastiveRootCause
    ? {
        scenario: stripPlainMd(brief.contrastiveRootCause.scenario || ''),
        currentBehavior: stripPlainMd(brief.contrastiveRootCause.currentBehavior || ''),
        expectedBehavior: stripPlainMd(brief.contrastiveRootCause.expectedBehavior || ''),
        divergence: stripPlainMd(brief.contrastiveRootCause.divergence || ''),
      }
    : null;

  let ibis = null;
  if (brief?.ibis) {
    const snapshotTime = formatEvidenceSnapshotLabel(brief.ibis.evidenceSnapshotAt);
    ibis = {
      issue: stripPlainMd(brief.ibis.issue || ''),
      positions: (Array.isArray(brief.ibis.positions) ? brief.ibis.positions : []).map((pos, idx) => ({
        id: pos.id || ('pos-' + (idx + 1)),
        label: stripPlainMd(pos.label || ''),
        stance: stripPlainMd(pos.stance || ''),
        supportingEvidence: dedupePlainList(pos.supportingEvidence || [], []),
        opposingEvidence: dedupePlainList(pos.opposingEvidence || [], []),
      })),
      unverifiedBoundaries: dedupePlainList(brief.ibis.unverifiedBoundaries || [], []),
      evidenceSnapshotAt: snapshotTime.evidenceSnapshotAt,
      evidenceSnapshotLabel: snapshotTime.evidenceSnapshotLabel,
    };
  }

  const legacySummary = isLegacy
    && legacyBody !== null
    && !isRedundantText(legacyBody, title)
    && !isRedundantText(legacyBody, headline)
    && (!observedPhenomenon || !isRedundantText(legacyBody, observedPhenomenon))
    ? legacyBody
    : null;

  const rawRisks = Array.isArray(brief?.risks) ? brief.risks : [];
  const rawFacts = Array.isArray(brief?.facts) ? brief.facts : [];
  const rawChanges = Array.isArray(brief?.changes) ? brief.changes : [];
  const rawVerification = Array.isArray(brief?.verification) ? brief.verification : [];

  const explicitAudit = brief?.audit || null;
  const legacySignals = explicitAudit ? null : extractLegacyAuditSignals(dec, escalationReason);
  const escalationTier = explicitAudit
    ? (explicitAudit.escalationTier ? stripPlainMd(explicitAudit.escalationTier) : null)
    : legacySignals.escalationTier;
  const codeSymbols = explicitAudit ? dedupePlainList(explicitAudit.codeSymbols || [], []) : legacySignals.codeSymbols;
  const commitHashes = explicitAudit ? dedupePlainList(explicitAudit.commitHashes || [], []) : legacySignals.commitHashes;
  const testNames = explicitAudit ? dedupePlainList(explicitAudit.testNames || [], []) : legacySignals.testNames;

  const sideEffects = rawRisks
    .filter(r => r.kind === 'side_effect')
    .map(r => ({
      label: DECISION_RISK_KIND_LABELS.side_effect,
      text: String(r.text || ''),
      severity: r.severity ?? null,
    }));
  for (const extraSE of (Array.isArray(explicitAudit?.sideEffects) ? explicitAudit.sideEffects : [])) {
    const clean = stripPlainMd(extraSE);
    if (!clean || sideEffects.some(item => isRedundantText(clean, item.text))) continue;
    sideEffects.push({ label: DECISION_RISK_KIND_LABELS.side_effect, text: clean, severity: null });
  }
  const operationalRisks = rawRisks
    .filter(r => r.kind !== 'side_effect')
    .map(r => ({
      kind: r.kind,
      label: DECISION_RISK_KIND_LABELS[r.kind] || r.kind || '待决风险',
      text: String(r.text || ''),
      severity: r.severity ?? null,
    }));
  const technicalFacts = rawFacts.map(f => ({
    label: String(f.label || ''),
    value: String(f.value || ''),
    mono: Boolean(f.mono),
    tone: f.tone || 'neutral',
  }));
  const changes = rawChanges.map(c => ({
    label: String(c.label || ''),
    text: String(c.text || ''),
  }));
  const verification = rawVerification.map(v => ({
    label: String(v.label || ''),
    status: v.status,
    statusLabel: DECISION_VERIFICATION_STATUS_LABELS[v.status] || v.status || '',
    detail: v.detail != null ? String(v.detail) : null,
  }));

  const summaryBadges = [];
  if (escalationReason || escalationTier) summaryBadges.push('升级说明');
  const clueCount = codeSymbols.length + commitHashes.length + testNames.length;
  if (clueCount > 0) summaryBadges.push('源码/测试线索 ' + clueCount);
  if (sideEffects.length > 0) summaryBadges.push('外部副作用 ' + sideEffects.length);
  if (operationalRisks.length > 0) summaryBadges.push('风险/待澄清 ' + operationalRisks.length);
  if (verification.length > 0) summaryBadges.push('验证项 ' + verification.length);
  if (technicalFacts.length > 0) summaryBadges.push('上下文事实 ' + technicalFacts.length);
  if (changes.length > 0) summaryBadges.push('改动点 ' + changes.length);

  const hasAuditContent = escalationReason !== null
    || escalationTier !== null
    || clueCount > 0
    || sideEffects.length > 0
    || operationalRisks.length > 0
    || technicalFacts.length > 0
    || changes.length > 0
    || verification.length > 0;

  const sbar = {
    isStructured,
    situation: { observedPhenomenon, scenarioCues, businessContext },
    contrastiveRootCause,
    ibis,
    legacySummary,
  };

  const leadCandidates = isStructured
    ? [observedPhenomenon, contrastiveRootCause?.divergence || '', headline, scenarioCues[0] || '']
    : [observedPhenomenon, headline, legacyBody ? firstSentence(legacyBody) : ''];
  let listLead = '';
  for (const cand of leadCandidates) {
    if (cand && !isRedundantText(cand, title)) {
      listLead = cand;
      break;
    }
  }

  const listRecommendation = cognitiveForcing.suppressListQuickReply
    || !shortRecommendation
    || isRedundantText(shortRecommendation, title)
    || (listLead && isRedundantText(shortRecommendation, listLead))
    ? ''
    : shortRecommendation;

  const projectedOptions = (Array.isArray(dec.options) ? dec.options : []).map(opt => {
    const rawTitle = stripPlainMd(opt.title || '');
    const neutralTitle = stripRecommendationSuffix(rawTitle);
    const displayTitle = cognitiveForcing.active ? neutralTitle : rawTitle;
    const businessConsequence = opt.businessConsequence ? stripPlainMd(opt.businessConsequence) : null;
    const engineeringConsequence = opt.engineeringConsequence ? stripPlainMd(opt.engineeringConsequence) : null;
    const rawDescription = opt.description ? stripPlainMd(opt.description) : null;
    const suppressDesc = !rawDescription
      || isRedundantText(rawDescription, displayTitle)
      || isRedundantText(rawDescription, neutralTitle)
      || (businessConsequence !== null && isRedundantText(rawDescription, businessConsequence))
      || (engineeringConsequence !== null && isRedundantText(rawDescription, engineeringConsequence));
    return {
      id: opt.id,
      title: displayTitle,
      neutralTitle,
      description: suppressDesc ? null : rawDescription,
      businessConsequence,
      engineeringConsequence,
      isRecommended: recommendedOptionId === opt.id,
    };
  });

  const recOpt = recommendedOptionId ? projectedOptions.find(o => o.id === recommendedOptionId) || null : null;
  const recommendedOptionTitle = recOpt ? recOpt.neutralTitle : null;
  const recRefs = [title, observedPhenomenon, contrastiveRootCause?.divergence || '', recommendedOptionTitle || ''].filter(Boolean);
  const dedupedRecommendation = recommendation && !recRefs.some(ref => isRedundantText(recommendation, ref))
    ? recommendation
    : '';
  const detailHeadline = isRedundantText(headline, title) ? '' : headline;

  return {
    stageLabel,
    statusTone: resolveDecisionStatusTone(dec),
    category,
    categoryLabel: cognitiveForcing.categoryLabel,
    cognitiveForcing,
    list: {
      lead: listLead,
      recommendation: listRecommendation,
      hasEscalation: escalationReason !== null || escalationTier !== null,
      hasSideEffects: sideEffects.length > 0,
      riskCount: rawRisks.length,
      hasHighRisk: rawRisks.some(r => r.severity === 'high'),
      auditSummaryBadges: summaryBadges,
    },
    detail: {
      headline: detailHeadline,
      sbar,
      options: projectedOptions,
      recommendationDisclosure: {
        text: dedupedRecommendation,
        recommendedOptionId,
        recommendedOptionTitle,
        collapsedByDefault: cognitiveForcing.collapseRecommendation,
      },
      auditDrawer: {
        escalationReason,
        escalationTier,
        codeSymbols,
        commitHashes,
        testNames,
        sideEffects,
        operationalRisks,
        technicalFacts,
        changes,
        verification,
        summaryBadges,
        hasContent: hasAuditContent,
      },
    },
  };
}

function pickRecommendedOption(decision, pres) {
  const options = Array.isArray(decision?.options) ? decision.options : [];
  const recId = pres?.detail?.recommendationDisclosure?.recommendedOptionId;
  if (recId) {
    const hit = options.find(o => o.id === recId);
    if (hit) return hit;
  }
  return options[0] || null;
}

function decisionActionLabel(action) {
  const labels = {
    approve: '按推荐批准',
    approve_with_edits: '带意见批准',
    reject: '打回重做',
    answer: '已提交答复',
  };
  return labels[action] || action || '已完成';
}

function isNonRecommendedSelection(decision, optionId, recommendedOptionId) {
  return Array.isArray(decision?.options)
    && decision.options.length > 0
    && Boolean(optionId)
    && optionId !== recommendedOptionId;
}

function reviewApproveButtonLabel(decision, optionId, recommendedOptionId, pres) {
  if (pres?.cognitiveForcing?.active) return '确认并批准所选方案';
  return isNonRecommendedSelection(decision, optionId, recommendedOptionId) ? '批准所选方案' : '按推荐批准';
}

function reviewSelectedHintText(decision, optionId, recommendedOptionId, pres) {
  const options = Array.isArray(decision?.options) ? decision.options : [];
  if (options.length === 0) return '';
  const forcing = Boolean(pres?.cognitiveForcing?.active);
  const selected = options.find(o => o.id === optionId);
  if (!selected) {
    return forcing ? '尚未选择方案 · 请先对比现象、根因与双方案代价后主动点选' : '当前未选择方案';
  }
  const rawTitle = String(selected.title || selected.id || '').trim();
  const title = forcing ? stripRecommendationSuffix(stripPlainMd(rawTitle)) : rawTitle;
  const shortTitle = title.length > 36 ? title.slice(0, 35) + '…' : title;
  const recSuffix = !forcing && selected.id === recommendedOptionId && !title.includes('推荐') ? '（推荐）' : '';
  return '当前选中：' + shortTitle + recSuffix;
}

function decisionStatusLabel(decision, pres) {
  if (!decision) return '未知';
  if (decision.status === 'open') return '待决策';
  if (decision.status === 'resolved') {
    const resolvedPres = pres || getDecisionPresentation(decision);
    const forcing = Boolean(resolvedPres?.cognitiveForcing?.active);
    if (decision.resolutionAction === 'approve') {
      if (forcing) return '已处理 · 确认批准所选方案';
      const recommendedOptId = resolvedPres?.detail?.recommendationDisclosure?.recommendedOptionId
        || decision.brief?.recommendedOptionId
        || decision.options?.[0]?.id
        || null;
      if (decision.resolutionOption && decision.options?.length && decision.resolutionOption !== recommendedOptId) {
        return '已处理 · 批准所选方案';
      }
    }
    return '已处理 · ' + decisionActionLabel(decision.resolutionAction);
  }
  if (decision.status === 'superseded') return '已被新版取代';
  if (decision.status === 'cancelled') return '已取消';
  return decision.status;
}

function createDecisionCategoryBadge(pres, isOpen) {
  if (pres?.cognitiveForcing?.active) {
    const badge = node('span', 'status-badge attention conflict-badge');
    badge.append(
      node('span', 'dot attention'),
      node('span', '', pres.categoryLabel || '产品规则冲突'),
    );
    return badge;
  }
  return createStatusBadge(isOpen === false ? 'completed' : 'attention', pres?.stageLabel || '方案拍板', false);
}

function cachedDecisionForBusiness(businessTaskId) {
  for (const dec of fetchedDecisionCache.values()) {
    if (dec && dec.businessTaskId === businessTaskId) return dec;
  }
  return null;
}

function findDecisionInSnapshot(decisionId) {
  if (!decisionId) return null;
  const openHit = openDecisionsList().find(d => d.id === decisionId);
  if (openHit) return openHit;
  const recentHit = recentDecisionsList().find(d => d.id === decisionId);
  if (recentHit) return recentHit;
  for (const biz of businessTasksList()) {
    if (biz.openDecision?.id === decisionId) return biz.openDecision;
    const hit = (biz.recentDecisions || []).find(d => d.id === decisionId);
    if (hit) return hit;
  }
  return fetchedDecisionCache.get(decisionId) || null;
}

function findPendingApprovalForTarget(target) {
  const list = pendingNativeApprovalsList();
  if (!list.length || !target) return null;
  if (target.kind === 'actor') {
    return list.find(item => item.taskId === target.actor.id) || null;
  }
  if (target.focusWorker) {
    const workerHit = list.find(item => item.taskId === target.focusWorker.id);
    if (workerHit) return workerHit;
  }
  return list.find(item => item.businessTaskId === target.biz.id) || null;
}

function computeAttentionQueue() {
  const items = [];
  const openDecs = [...openDecisionsList()].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0) || String(a.id).localeCompare(String(b.id)));
  for (const dec of openDecs) {
    items.push({ kind: 'decision', key: 'decision:' + dec.id, decision: dec, biz: businessById(dec.businessTaskId) });
  }
  const approvals = [...pendingNativeApprovalsList()].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0) || String(a.id).localeCompare(String(b.id)));
  for (const appr of approvals) {
    items.push({ kind: 'approval', key: 'approval:' + appr.id, approval: appr, biz: appr.businessTaskId ? businessById(appr.businessTaskId) : null });
  }
  return items;
}

function advanceFocusSelectionAfterResolve(resolvedKey) {
  if (viewMode !== 'focus') return;
  const queue = computeAttentionQueue();
  const idx = queue.findIndex(item => item.key === resolvedKey);
  const remaining = queue.filter(item => item.key !== resolvedKey);
  if (!remaining.length) {
    focusSelectedKey = null;
    return;
  }
  const nextItem = idx >= 0 && idx < remaining.length ? remaining[idx] : remaining[0];
  focusSelectedKey = nextItem.key;
}

function renderAccessBadge() {
  const pill = $('readonly-pill');
  if (!pill) return;
  setClass(pill, 'writable', isLocalWritable);
  if (isLocalWritable) {
    pill.textContent = '本机可写 · 命令通道';
    pill.title = '本机回环命令通道已就绪：支持决策拍板、原生审批与信任档位调整';
  } else {
    pill.textContent = '局域网只读 · 仅观测';
    pill.title = '当前通过非本机地址访问：仅观测运行态势与决策状态，写操作已锁定';
  }
}

function deriveWorkbenchState(viewportWidth) {
  const vw = typeof viewportWidth === 'number' && viewportWidth > 0 ? viewportWidth : getViewportWidth();
  const narrowRail = vw < 880;
  const narrowRight = vw < 1200;
  const narrowFocusQueue = vw < 880;
  const hasResolvedTarget = Boolean(resolveDrawerTarget());
  const attentionQueueLen = computeAttentionQueue().length;

  let workspaceMode;
  if (viewMode === 'focus') {
    workspaceMode = attentionQueueLen > 0 ? 'focus_queue' : 'focus_zero';
  } else {
    workspaceMode = hasResolvedTarget ? 'panorama_inspect' : 'panorama_empty';
  }

  const railPersonality = workspaceMode === 'focus_zero'
    ? 'hidden'
    : workspaceMode === 'focus_queue'
      ? 'focus_queue'
      : 'panorama';

  const railVisible = workspaceMode === 'focus_zero'
    ? false
    : workspaceMode === 'focus_queue'
      ? (narrowFocusQueue ? (railUserOpen === true) : focusQueueUserOpen)
      : (railUserOpen === null ? !narrowRail : railUserOpen);

  return {
    vw,
    narrowRail,
    narrowRight,
    narrowFocusQueue,
    hasResolvedTarget,
    attentionQueueLen,
    workspaceMode,
    railPersonality,
    railVisible,
    drawerVisible: workspaceMode === 'panorama_inspect',
    focusPaneVisible: workspaceMode === 'focus_queue' || workspaceMode === 'focus_zero',
    emptyWorkspaceVisible: workspaceMode === 'panorama_empty',
  };
}

function renderViewModeControls() {
  const panBtn = $('mode-panorama-btn');
  const focBtn = $('mode-focus-btn');
  const badge = $('attention-count-badge');

  const openCount = openDecisionsList().length + pendingNativeApprovalsList().length;
  if (badge) {
    badge.hidden = openCount <= 0;
    badge.textContent = String(openCount);
  }
  if (panBtn) {
    const active = viewMode === 'panorama';
    setClass(panBtn, 'active', active);
    if (typeof panBtn.setAttribute === 'function') panBtn.setAttribute('aria-selected', String(active));
  }
  if (focBtn) {
    const active = viewMode === 'focus';
    setClass(focBtn, 'active', active);
    if (typeof focBtn.setAttribute === 'function') focBtn.setAttribute('aria-selected', String(active));
  }
  reconcileWorkbenchShell();
}

function setViewMode(mode, options) {
  const nextMode = mode === 'focus' ? 'focus' : 'panorama';
  const preserveSelection = Boolean(options && options.preserveSelection);
  if (viewMode === nextMode) {
    reconcileWorkbenchShell();
    return;
  }
  closeArtifactSheet();
  viewMode = nextMode;
  if (nextMode === 'focus' && selectedEntity) {
    closeDrawer();
  }
  renderViewModeControls();
  if (nextMode === 'focus') {
    renderFocusInbox(true);
  } else if (!preserveSelection) {
    renderOverview(true);
  }
  reconcileWorkbenchShell();
}

async function resolveDecisionCommand(decision, payload) {
  if (!isLocalWritable || !decision) return false;
  const cmdKey = 'dec:' + decision.id;
  if (inFlightCommands.has(cmdKey)) return false;
  inFlightCommands.add(cmdKey);
  renderOverview(true);
  if (selectedEntity) { decisionViewKey = null; renderDrawer(); }
  if (viewMode === 'focus') renderFocusInbox(true);

  try {
    const response = await commandFetch('/api/v1/decisions/' + encodeURIComponent(decision.id) + '/resolve', {
      method: 'POST',
      body: JSON.stringify({
        expectedVersion: decision.version,
        ...payload,
      }),
    });
    const data = await response.json().catch(() => ({}));
    if (response.status === 409) {
      if (data?.outcome === 'already_resolved') decisionDrafts.delete(decision.id);
      if (data?.current) fetchedDecisionCache.set(data.current.id, data.current);
      showToast('该待办已在其他端处理或已更新至新版，已自动刷新');
      await refresh(true);
      return false;
    }
    if (!response.ok) {
      showToast(data?.error || ('提交决策失败 · HTTP ' + response.status));
      return false;
    }
    decisionDrafts.delete(decision.id);
    if (data?.decision) fetchedDecisionCache.set(data.decision.id, data.decision);
    advanceFocusSelectionAfterResolve('decision:' + decision.id);
    showToast('决策已提交并同步全通道');
    await refresh(true);
    return true;
  } catch (error) {
    showToast('提交决策失败：' + (error?.message || String(error)));
    return false;
  } finally {
    inFlightCommands.delete(cmdKey);
    renderOverview(true);
    if (selectedEntity) { decisionViewKey = null; renderDrawer(); }
    if (viewMode === 'focus') renderFocusInbox(true);
  }
}

async function resolveNativeApprovalCommand(appr, decisionChoice) {
  if (!isLocalWritable || !appr) return false;
  const cmdKey = 'appr:' + appr.id;
  if (inFlightCommands.has(cmdKey)) return false;
  inFlightCommands.add(cmdKey);
  renderOverview(true);
  if (selectedEntity) { drawerGuidanceKey = null; renderDrawer(); }
  if (viewMode === 'focus') renderFocusInbox(true);

  try {
    const routeApprovalId = appr.requestId || appr.id;
    const response = await commandFetch('/api/v1/approvals/' + encodeURIComponent(routeApprovalId) + '/resolve', {
      method: 'POST',
      body: JSON.stringify({
        taskId: appr.taskId,
        requestId: appr.requestId,
        epoch: appr.epoch,
        threadId: appr.threadId,
        turnId: appr.turnId,
        decision: decisionChoice,
      }),
    });
    const data = await response.json().catch(() => ({}));
    if (response.status === 409) {
      showToast('该待办已在其他端处理或已更新至新版，已自动刷新');
      await refresh(true);
      return false;
    }
    if (!response.ok) {
      showToast(data?.error || ('提交审批失败 · HTTP ' + response.status));
      return false;
    }
    advanceFocusSelectionAfterResolve('approval:' + appr.id);
    showToast(decisionChoice === 'approve' ? '已批准执行，正在同步任务群' : '已拒绝执行，正在同步任务群');
    await refresh(true);
    return true;
  } catch (error) {
    showToast('提交审批失败：' + (error?.message || String(error)));
    return false;
  } finally {
    inFlightCommands.delete(cmdKey);
    renderOverview(true);
    if (selectedEntity) { drawerGuidanceKey = null; renderDrawer(); }
    if (viewMode === 'focus') renderFocusInbox(true);
  }
}

async function updateBusinessTaskTrustCommand(biz, nextLevel) {
  if (!isLocalWritable || !biz) return false;
  const currentLevel = biz.trustLevel || 'supervised';
  if (currentLevel === nextLevel) return true;
  const cmdKey = 'trust:' + biz.id;
  if (inFlightCommands.has(cmdKey)) return false;
  inFlightCommands.add(cmdKey);
  if (selectedEntity) { drawerTrustKey = null; renderDrawer(); }
  if (viewMode === 'focus') renderFocusInbox(true);

  try {
    const response = await commandFetch('/api/v1/business-tasks/' + encodeURIComponent(biz.id) + '/trust', {
      method: 'PATCH',
      body: JSON.stringify({ trustLevel: nextLevel }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      showToast(data?.error || ('切换信任档位失败 · HTTP ' + response.status));
      return false;
    }
    if (data?.businessTask) {
      biz.trustLevel = data.businessTask.trustLevel;
      biz.trustSource = data.businessTask.trustSource;
    }
    showToast('信任档位已切换为 ' + nextLevel);
    await refresh(true);
    return true;
  } catch (error) {
    showToast('切换信任档位失败：' + (error?.message || String(error)));
    return false;
  } finally {
    inFlightCommands.delete(cmdKey);
    renderOverview(true);
    if (selectedEntity) { drawerTrustKey = null; renderDrawer(); }
    if (viewMode === 'focus') renderFocusInbox(true);
  }
}

function nextDeliveryIdempotencyKey(prefix) {
  deliveryActionSeq++;
  const rand = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID().slice(0, 8)
    : Math.random().toString(36).slice(2, 8);
  return prefix + '-' + Date.now() + '-' + deliveryActionSeq + '-' + rand;
}

async function triggerDeliveryBatchCommand(group) {
  if (!isLocalWritable || !group || !group.projectId) return false;
  const cmdKey = 'delivery:batch:' + group.projectId + ':' + group.repository;
  if (inFlightCommands.has(cmdKey)) return false;
  inFlightCommands.add(cmdKey);
  renderOverview(true);

  try {
    const ids = Array.isArray(group.items)
      ? group.items.map(item => item.businessTaskId).filter(Boolean).slice(0, 100)
      : [];
    const payload = {
      action: 'trigger_batch',
      repository: group.repository,
      ...(ids.length ? { businessTaskIds: ids } : {}),
      idempotencyKey: nextDeliveryIdempotencyKey('batch'),
    };
    const response = await commandFetch('/api/v1/projects/' + encodeURIComponent(group.projectId) + '/delivery-actions', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      showToast(data?.error || ('触发合批发车失败 · HTTP ' + response.status));
      if (response.status === 409) await refresh(true);
      return false;
    }
    showToast(data?.summary || ('已向协调者发送 ' + group.repository + ' 批量验收与合入指令'));
    await refresh(true);
    return true;
  } catch (error) {
    showToast('触发合批发车失败：' + (error?.message || String(error)));
    return false;
  } finally {
    inFlightCommands.delete(cmdKey);
    renderOverview(true);
  }
}

async function triggerDeliverySplitCommand(projectId, item) {
  if (!isLocalWritable || !projectId || !item?.businessTaskId) return false;
  const cmdKey = 'delivery:split:' + item.businessTaskId;
  if (inFlightCommands.has(cmdKey)) return false;
  inFlightCommands.add(cmdKey);
  renderOverview(true);

  try {
    const response = await commandFetch('/api/v1/projects/' + encodeURIComponent(projectId) + '/delivery-actions', {
      method: 'POST',
      body: JSON.stringify({
        action: 'split_single',
        businessTaskId: item.businessTaskId,
        idempotencyKey: nextDeliveryIdempotencyKey('split'),
      }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      showToast(data?.error || ('拆分单走失败 · HTTP ' + response.status));
      if (response.status === 409) await refresh(true);
      return false;
    }
    const label = item.issueNumber !== null && item.issueNumber !== undefined ? '#' + item.issueNumber : (item.title || item.businessTaskId);
    showToast(data?.summary || ('已向协调者发送单条拆分指令：' + label));
    await refresh(true);
    return true;
  } catch (error) {
    showToast('拆分单走失败：' + (error?.message || String(error)));
    return false;
  } finally {
    inFlightCommands.delete(cmdKey);
    renderOverview(true);
  }
}

function conciseActorSummary(actor) {
  if (!actor) return '无可用记录';
  const op = fallbackActorOperational(actor);
  if (op.guidance && op.guidance.prompt) return op.guidance.prompt;
  if (actor.display?.oneLineSummary) return actor.display.oneLineSummary;
  if (actor.summary && actor.summary.text) return actor.summary.text;
  const work = actor.workSummary;
  if (work?.kind === 'event' && work.event?.text) return work.event.text;
  if (work?.kind === 'waiting' && work.text) return work.text;
  if (actor.latestReport?.text) return actor.latestReport.text;
  if (actor.waitingReason) return actor.waitingReason;
  if (actor.nextReminder?.text) return '定时唤醒：' + actor.nextReminder.text;
  if (actor.lifecycle?.kind === 'completed' && actor.lifecycle.summary) return actor.lifecycle.summary;
  return '暂无可见输出记录';
}

function conciseBusinessSummary(biz, rollup, workers) {
  const ordered = [...(workers || [])].sort((a, b) => fallbackActorOperational(b).rank - fallbackActorOperational(a).rank || (b.updatedAt || 0) - (a.updatedAt || 0));
  const lead = ordered.find(w => {
    const s = fallbackActorOperational(w).status;
    return s === 'attention' || s === 'failed' || s === 'running';
  });
  if (lead) return conciseActorSummary(lead);
  if (rollup.note) return rollup.note;
  const reminderWorker = ordered.find(w => w.nextReminder);
  if (reminderWorker) {
    const reminder = reminderWorker.nextReminder;
    const workerSub = fallbackActorOperational(reminderWorker).subLabel || '';
    const timeText = formatClockHM(reminder.dueAt);
    const prefix = timeText
      ? '定时唤醒 ' + timeText
      : (workerSub.startsWith('定时唤醒') ? workerSub : '定时唤醒');
    const reminderText = (reminder.text || '').trim();
    return reminderText ? prefix + ' · ' + reminderText : prefix;
  }
  if (rollup.subLabel && rollup.subLabel.startsWith('定时唤醒')) {
    return rollup.subLabel;
  }
  const leadIdle = ordered.find(w => fallbackActorOperational(w).status === 'idle');
  if (leadIdle) {
    const idleSummary = conciseActorSummary(leadIdle);
    if (idleSummary && idleSummary !== '暂无可见输出记录' && idleSummary !== '无可用记录') {
      return idleSummary;
    }
  }
  const lifecycleSummary = (biz.lifecycle?.summary || '').trim();
  if (lifecycleSummary && lifecycleSummary !== 'Registered by coordinator') {
    return lifecycleSummary;
  }
  return rollup.subLabel || '等待协调者推进';
}

function createStatusBadge(status, subLabel, compact, large) {
  const meta = OP_STATUS[status] || OP_STATUS.idle;
  const isTerminated = meta.key === 'completed' && subLabel === '已终止';
  const badge = node('span', 'status-badge ' + meta.key + (isTerminated ? ' terminated' : '') + (large ? ' lg' : ''));
  if (meta.key === 'completed') {
    badge.append(node('span', 'status-icon', isTerminated ? '—' : '✓'));
  } else {
    badge.append(node('span', 'dot ' + meta.key + (meta.key === 'running' ? ' pulse' : '')));
  }
  const primary = meta.key === 'completed' && subLabel ? subLabel : (compact ? meta.shortLabel : meta.label);
  badge.append(node('span', '', primary));
  if (subLabel && meta.key !== 'completed' && !compact && subLabel !== meta.label && subLabel !== meta.shortLabel) {
    badge.append(node('span', 'status-sub', '· ' + subLabel));
  }
  if (snapshotStale && meta.key === 'running') {
    badge.append(node('span', 'stale-micro', '最后已知'));
  }
  return badge;
}

function showError(message) {
  const banner = $('page-error');
  if (!banner) return;
  banner.hidden = !message;
  banner.textContent = message || '';
}

function renderConnection() {
  const dot = $('connection-dot');
  const text = $('connection-text');
  const chip = $('runtime-chip');
  const live = stream && stream.readyState === EventSource.OPEN;
  const ok = !snapshotStale && (!selectedId || live);
  if (dot) dot.className = 'dot ' + (ok ? 'green pulse' : 'amber');
  if (text) {
    text.textContent = snapshotStale ? '数据不可用 · 最后已知状态'
      : !selectedId ? '看板已连接'
      : live ? '实时连接已建立'
      : stream ? '连接中断，正在重连'
      : '执行记录正在重新读取';
  }
  if (chip) setClass(chip, 'stale', snapshotStale || !ok);
}

function renderRuntime() {
  setClass($('app'), 'is-stale', snapshotStale);
  if (!snapshot) return;
  const runtime = snapshot.runtime;
  const now = snapshot.now + Math.max(0, Date.now() - snapshotReceivedAt);
  const age = runtime ? Math.max(0, now - runtime.lastSeenAt) : null;
  const alive = Boolean(runtime && runtime.status === 'running' && age < Math.max(15000, runtime.intervalMs * 3));

  const runtimeDot = $('runtime-dot');
  const runtimeStatus = $('runtime-status');
  const runtimeDetail = $('runtime-detail');
  const dataDir = $('data-dir');
  const popBadge = $('pop-health-badge');
  const popDl = $('runtime-meta-dl');

  const statusText = (alive ? '服务心跳正常' : runtime?.status === 'running' ? '服务心跳已过期' : runtime ? '服务已停止' : '服务心跳未知')
    + (snapshotStale ? ' · 最后已知记录' : '');

  if (runtimeDot) runtimeDot.className = 'dot ' + (alive ? 'running pulse' : runtime ? 'attention' : 'idle');
  if (runtimeStatus) runtimeStatus.textContent = statusText;
  if (runtimeDetail) {
    runtimeDetail.textContent = runtime
      ? '全局 Runtime · PID ' + runtime.pid + ' · 最后心跳 ' + formatExactTime(runtime.lastSeenAt) + '（' + formatDurationMs(age) + '前）'
      : '没有可用的全局 Runtime 心跳记录';
  }
  if (dataDir) dataDir.textContent = snapshot.dataDir || '';

  if (popBadge) {
    popBadge.className = 'status-badge ' + (snapshotStale ? 'attention' : alive ? 'running' : runtime ? 'failed' : 'idle');
    popBadge.textContent = snapshotStale ? '数据陈旧' : alive ? '心跳正常' : runtime?.status === 'running' ? '心跳已过期' : runtime ? '已停止' : '未知';
  }
  if (popDl) {
    const frag = document.createDocumentFragment();
    const rows = [
      ['Runtime 状态', runtime ? runtime.status : '未检测到'],
      ['进程 PID', runtime ? String(runtime.pid) : '—'],
      ['最后心跳', runtime ? formatExactTime(runtime.lastSeenAt) : '—'],
      ['心跳延迟', age !== null ? formatDurationMs(age) : '—'],
      ['心跳周期', runtime ? formatDurationMs(runtime.intervalMs) : '—'],
      ['连接状态', $('connection-text')?.textContent || '—'],
    ];
    for (const [label, value] of rows) {
      frag.append(node('dt', '', label), node('dd', '', value));
    }
    popDl.replaceChildren(frag);
  }
}

function syncProjectFilterOptions() {
  const select = $('project-filter');
  if (!select || !snapshot) return;
  const projects = snapshot.projects || [];
  const current = projectFilter;
  const existingValues = Array.from(select.childNodes || [])
    .filter(opt => opt && typeof opt.value === 'string')
    .map(opt => opt.value);
  const nextValues = ['', ...projects.map(project => project.id)];
  if (existingValues.length === nextValues.length && existingValues.every((value, idx) => value === nextValues[idx])) {
    return;
  }
  const frag = document.createDocumentFragment();
  const allOpt = node('option', '', projects.length ? '全部项目 (' + projects.length + ')' : '全部项目');
  allOpt.value = '';
  frag.append(allOpt);
  for (const project of projects) {
    const opt = node('option', '', project.name);
    opt.value = project.id;
    frag.append(opt);
  }
  select.replaceChildren(frag);
  if (current && projects.some(project => project.id === current)) {
    select.value = current;
  } else {
    projectFilter = '';
    select.value = '';
  }
}

function matchesSearch(parts) {
  const query = searchQuery.trim().toLowerCase();
  if (!query) return true;
  return parts.filter(Boolean).join(' ').toLowerCase().includes(query);
}

function computeLegacyWorkers(tasks, businessTasks) {
  const assigned = new Set(businessTasks.flatMap(biz => (biz.workers || []).map(w => w.id)));
  const explicit = snapshot?.unassociatedWorkers;
  if (Array.isArray(explicit) && explicit.length > 0) return explicit;
  return tasks.filter(task => task.role !== 'coordinator' && !assigned.has(task.id));
}

function computeKpiCounts() {
  const counts = { all: 0, attention: 0, failed: 0, running: 0, idle: 0, completed: 0 };
  const projOk = pid => !projectFilter || pid === projectFilter;
  const business = businessTasksList();
  for (const biz of business) {
    if (!projOk(biz.projectId)) continue;
    const rollup = businessRollup(biz);
    if (biz.lifecycle.kind === 'historical') {
      counts.completed++;
    } else {
      counts.all++;
      counts[rollup.status]++;
    }
  }
  const legacy = computeLegacyWorkers(allTasks(), business);
  for (const worker of legacy) {
    if (!projOk(worker.projectId)) continue;
    const op = fallbackActorOperational(worker);
    if (op.status === 'completed') {
      counts.completed++;
    } else {
      counts.all++;
      counts[op.status]++;
    }
  }
  return counts;
}

function renderCoordinatorStrip() {
  const container = $('coordinator-strip-list');
  if (!container) return;
  const projects = snapshot?.projects || [];
  if (!projects.length) {
    container.replaceChildren(node('span', 'coord-empty', '尚无已配置项目'));
    return;
  }
  const tasksById = taskMap();
  const frag = document.createDocumentFragment();
  for (const project of projects) {
    const coord = tasksById.get(project.coordinatorTaskId);
    const op = fallbackActorOperational(coord);
    const selected = selectedEntity?.kind === 'actor' && selectedEntity.id === project.coordinatorTaskId;
    const pill = node('button', 'coord-pill state-' + op.status + (selected ? ' selected' : ''));
    pill.type = 'button';
    pill.dataset.selectActor = project.coordinatorTaskId;
    pill.dataset.projectId = project.id;
    pill.title = '点击在右侧抽屉检视 ' + project.name + ' 项目协调者';
    pill.append(
      node('span', 'dot ' + op.status + (op.status === 'running' ? ' pulse' : '')),
      node('span', 'coord-name', project.name),
      node('span', 'coord-state ' + op.status, (op.status === 'attention' ? '需介入·' + op.subLabel : OP_STATUS[op.status].shortLabel) + (snapshotStale && op.status === 'running' ? ' · 最后已知' : '')),
    );
    if (op.stall) {
      const sb = buildStallBadge(op.stall);
      if (sb) pill.append(sb);
    }
    pill.append(
      node('span', 'coord-note', conciseActorSummary(coord)),
      node('span', 'coord-inspect-hint', '↗'),
    );
    pill.addEventListener('click', () => selectEntity('actor', project.coordinatorTaskId));
    frag.append(pill);
  }
  container.replaceChildren(frag);
}

function repoShortName(repository) {
  const raw = String(repository || '').trim();
  const slash = raw.indexOf('/');
  return slash >= 0 && slash < raw.length - 1 ? raw.slice(slash + 1) : raw;
}

function formatDeliveryPolicyCompactBadge(policy) {
  const p = normalizeDeliveryPolicy(policy);
  const vText = p.verification.mode === 'batch' ? '批验' : p.verification.mode === 'per_issue' ? '单验' : '手验';
  const prText = p.pr.mode === 'batch' ? '批量PR' : p.pr.mode === 'hybrid_on_quota' ? '混用PR' : '单PR';
  if (p.verification.mode === 'batch') {
    const waitText = p.verification.maxWaitMinutes > 0 ? (p.verification.maxWaitMinutes + 'm') : '不限时';
    return vText + ' · ' + prText + ' · 满' + p.verification.batchSize + '单/' + waitText;
  }
  return vText + ' · ' + prText;
}

function formatGroupTriggerBadge(group) {
  const items = Array.isArray(group?.items) ? group.items : [];
  const nonUrgentCount = items.filter(item => !item.isUrgentException).length;
  if (group.triggerStatus === 'ready_by_count') return { text: '已满单可发车', cls: 'ok' };
  if (group.triggerStatus === 'ready_by_wait') return { text: '已超时可发车', cls: 'ok' };
  if (group.triggerStatus === 'manual_only') return { text: '仅手动发车', cls: 'warn' };
  if (group.triggerStatus === 'per_issue') return { text: '逐单模式', cls: 'neutral' };
  const waitSuffix = Number(group.maxWaitMinutes || 0) > 0
    ? (' · ' + Number(group.oldestWaitMinutes || 0) + '/' + Number(group.maxWaitMinutes) + 'm')
    : '';
  return {
    text: '攒批中 ' + nonUrgentCount + '/' + Number(group.batchSize || 3) + waitSuffix,
    cls: 'info',
  };
}

function renderDeliveryQueueStrip() {
  const strip = $('delivery-queue-strip');
  if (!strip) return;
  const allQueues = Array.isArray(snapshot?.deliveryQueues) ? snapshot.deliveryQueues : [];
  const queues = projectFilter ? allQueues.filter(q => q.projectId === projectFilter) : allQueues;
  if (!queues.length) {
    strip.hidden = true;
    strip.replaceChildren();
    return;
  }
  strip.hidden = false;

  const totalPending = queues.reduce((sum, q) => sum + Number(q.totalPendingCount || 0), 0);
  const totalReady = queues.reduce((sum, q) => sum + Number(q.readyGroupCount || 0), 0);
  const rulesConfigured = snapshot?.intakeRulesConfigured !== false;
  const firstProjectId = (queues.find(q => Number(q.totalPendingCount || 0) > 0) || queues[0])?.projectId || '';

  if (totalPending === 0) {
    const bar = node('div', 'delivery-compact-bar');
    const left = node('div', 'delivery-compact-left');
    const badgeText = (queues.length > 1 ? queues.length + ' 项目 · ' : '') + formatDeliveryPolicyCompactBadge(queues[0]?.policy);
    const badgeEl = node('span', 'delivery-compact-badge', badgeText);
    badgeEl.title = '当前交付策略：' + badgeText;
    left.append(
      node('span', 'dot idle'),
      badgeEl,
      node('span', 'delivery-compact-count tnum', '待合批 0'),
    );
    bar.append(left);
    if (rulesConfigured) {
      const btn = node('button', 'delivery-policy-link-btn', '调整规则');
      btn.type = 'button';
      btn.dataset.deliveryOpenPolicy = firstProjectId;
      btn.title = '查看或调整真机验收与批量 PR 交付策略';
      btn.addEventListener('click', () => openIntakeModal('delivery', firstProjectId));
      bar.append(btn);
    }
    strip.replaceChildren(bar);
    return;
  }

  const panel = node('div', 'delivery-queue-panel' + (deliveryQueueCollapsed ? ' collapsed' : ''));
  const head = node('div', 'delivery-queue-head');
  const collapseBtn = node('button', 'delivery-collapse-btn');
  collapseBtn.type = 'button';
  if (typeof collapseBtn.setAttribute === 'function') {
    collapseBtn.setAttribute('aria-expanded', String(!deliveryQueueCollapsed));
  }
  collapseBtn.append(
    node('span', '', deliveryQueueCollapsed ? '▸' : '▾'),
    node('span', '', '待合批验收 / PR 队列'),
    node('span', 'lane-count tnum', totalPending),
  );
  if (totalReady > 0) {
    collapseBtn.append(node('span', 'delivery-ready-pill tnum', '可发车 ' + totalReady));
  }
  collapseBtn.addEventListener('click', () => {
    deliveryQueueCollapsed = !deliveryQueueCollapsed;
    renderOverview(true);
  });
  head.append(collapseBtn);

  if (rulesConfigured) {
    const policyBtn = node('button', 'delivery-policy-link-btn', '调整策略');
    policyBtn.type = 'button';
    policyBtn.dataset.deliveryOpenPolicy = firstProjectId;
    policyBtn.title = '查看或调整真机验收与批量 PR 交付策略';
    policyBtn.addEventListener('click', event => {
      stopProp(event);
      openIntakeModal('delivery', firstProjectId);
    });
    head.append(policyBtn);
  }
  panel.append(head);

  const body = node('div', 'delivery-queue-body');
  body.hidden = deliveryQueueCollapsed;

  for (const queue of queues) {
    for (const group of (queue.groups || [])) {
      const isReady = group.triggerStatus === 'ready_by_count' || group.triggerStatus === 'ready_by_wait';
      const card = node('div', 'delivery-group-card' + (isReady ? ' ready' : ''));
      card.dataset.deliveryRepo = group.repository;
      card.dataset.projectId = group.projectId;

      const gHead = node('div', 'delivery-group-head');
      const gMeta = node('div', 'delivery-group-meta');
      if (queues.length > 1) {
        gMeta.append(node('span', 'project-chip', queue.projectName || queue.projectId));
      }
      const repoEl = node('span', 'delivery-repo-name mono', repoShortName(group.repository));
      repoEl.title = group.repository;
      gMeta.append(repoEl);

      if (group.maxOpenPrs !== null && group.maxOpenPrs !== undefined) {
        const qr = group.quotaRule || null;
        const quotaPrefix = qr && qr.scope === 'authors'
          ? (Array.isArray(qr.authors) && qr.authors.length === 1 ? '本人PR上限 ' : '指定作者PR上限 ')
          : 'PR上限 ';
        const quotaEl = node('span', 'delivery-quota-pill tnum', quotaPrefix + group.maxOpenPrs);
        if (qr) {
          const scopeDesc = qr.scope === 'authors'
            ? ('仅统计作者：' + (qr.authors || []).join(', '))
            : '统计全仓作者';
          const draftDesc = qr.excludeDraftPrs ? '排除草稿 PR' : '包含草稿 PR';
          quotaEl.title = '仓库 PR 上限 ≤ ' + qr.maxOpenPrs + '（' + scopeDesc + ' · ' + draftDesc + '）';
        }
        gMeta.append(quotaEl);
      }

      const trig = formatGroupTriggerBadge(group);
      const trigEl = node('span', 'delivery-trigger-badge ' + trig.cls, trig.text);
      trigEl.title = group.triggerReason || trig.text;
      gMeta.append(trigEl);

      const batchCmdKey = 'delivery:batch:' + group.projectId + ':' + group.repository;
      const batchBusy = inFlightCommands.has(batchCmdKey);
      const batchBtn = node('button', 'delivery-batch-btn', batchBusy ? '发车中…' : '立即合批发车');
      batchBtn.type = 'button';
      batchBtn.dataset.deliveryBatch = group.projectId + ':' + group.repository;
      batchBtn.disabled = !isLocalWritable || batchBusy;
      batchBtn.title = !isLocalWritable
        ? '仅限本机 127.0.0.1 操作（局域网只读）'
        : ('立即触发 ' + group.repository + ' 批量验收与合入（' + (group.items?.length || 0) + ' 项）');
      batchBtn.addEventListener('click', event => {
        stopProp(event);
        void triggerDeliveryBatchCommand(group);
      });

      gHead.append(gMeta, batchBtn);
      card.append(gHead);

      const blockers = Array.isArray(group.dispatchBlockers) ? group.dispatchBlockers : [];
      if (blockers.length > 0) {
        const blockersRow = node('div', 'delivery-blockers-row');
        for (const blocker of blockers) {
          const pill = node('span', 'delivery-blocker-pill', '⏸ ' + blocker.label);
          pill.dataset.deliveryBlocker = blocker.kind || 'unknown';
          pill.title = blocker.detail || blocker.label;
          blockersRow.append(pill);
        }
        card.append(blockersRow);
      }

      const itemsWrap = node('div', 'delivery-group-items');
      for (const item of (group.items || [])) {
        const row = node('div', 'delivery-queue-item');
        row.dataset.businessTaskId = item.businessTaskId;

        const refLabel = item.issueNumber !== null && item.issueNumber !== undefined
          ? ('#' + item.issueNumber)
          : formatShortId(item.businessTaskId);
        const linkBtn = node('button', 'delivery-item-link');
        linkBtn.type = 'button';
        linkBtn.dataset.selectBusiness = item.businessTaskId;
        linkBtn.append(
          node('span', 'id-chip', refLabel),
          node('span', 'delivery-item-title', item.title || refLabel),
        );
        const repoNote = item.issueRepository && item.issueRepository.toLowerCase() !== String(group.repository || '').toLowerCase()
          ? (' · Issue 归属 ' + item.issueRepository + '，实际改动 ' + group.repository)
          : '';
        linkBtn.title = refLabel + ' ' + (item.title || '') + repoNote + '（点击在右侧工作台查看详情）';
        linkBtn.addEventListener('click', () => {
          if (viewMode !== 'panorama') setViewMode('panorama');
          selectEntity('business', item.businessTaskId);
        });

        const right = node('div', 'delivery-item-right');
        if (item.isCrossRepo) {
          const crossEl = node('span', 'delivery-cross-pill', '跨仓');
          const companionList = Array.isArray(item.companionRepositories) && item.companionRepositories.length
            ? item.companionRepositories.map(repoShortName).join(', ')
            : '';
          crossEl.title = '跨仓联动单：除 ' + repoShortName(group.repository) + ' 外还涉及 ' + (companionList || '其他代码仓');
          right.append(crossEl);
        }
        const waitEl = node('span', 'delivery-wait-pill tnum', '已等 ' + Number(item.waitingMinutes || 0) + 'm');
        waitEl.title = '等待验收开始：' + formatExactTime(item.waitingSince);
        right.append(waitEl);

        if (item.isUrgentException) {
          const urgentLabel = item.matchedUrgentLabels?.length ? item.matchedUrgentLabels.join('/') : '加急';
          const urgentEl = node('span', 'delivery-urgent-pill', '紧急例外: ' + urgentLabel);
          urgentEl.title = '命中加急直通标签，免等待批量直接走单';
          right.append(urgentEl);
        }

        const splitCmdKey = 'delivery:split:' + item.businessTaskId;
        const splitBusy = inFlightCommands.has(splitCmdKey);
        const splitBtn = node('button', 'delivery-split-btn', splitBusy ? '拆分中…' : '单走');
        splitBtn.type = 'button';
        splitBtn.dataset.deliverySplit = item.businessTaskId;
        splitBtn.disabled = !isLocalWritable || splitBusy;
        splitBtn.title = !isLocalWritable
          ? '仅限本机 127.0.0.1 操作（局域网只读）'
          : '将该单从合批队列拆分，独立验证并单独发 PR';
        splitBtn.addEventListener('click', event => {
          stopProp(event);
          void triggerDeliverySplitCommand(group.projectId, item);
        });
        right.append(splitBtn);

        row.append(linkBtn, right);
        itemsWrap.append(row);
      }
      card.append(itemsWrap);
      body.append(card);
    }
  }

  panel.append(body);
  strip.replaceChildren(panel);
}

function renderKpiFilters() {
  const container = $('kpi-filters');
  if (!container) return;
  const counts = computeKpiCounts();
  const defs = [
    { key: 'all', label: '活跃任务', count: counts.all, cls: '', dot: null },
    { key: 'attention', label: '需人工介入', count: counts.attention, cls: 'sev-attention', dot: 'attention' },
    { key: 'failed', label: '执行失败', count: counts.failed, cls: 'sev-failed', dot: 'failed' },
    { key: 'running', label: '执行中', count: counts.running, cls: 'sev-running', dot: 'running' },
    { key: 'idle', label: '空闲待命', count: counts.idle, cls: '', dot: 'idle' },
    { key: 'completed', label: '已交付/终止', count: counts.completed, cls: '', dot: 'completed' },
  ];
  const frag = document.createDocumentFragment();
  for (const def of defs) {
    const active = statusFilter === def.key;
    const btn = node('button', 'kpi-pill' + (def.cls ? ' ' + def.cls : '') + (def.count > 0 ? ' has-count' : '') + (active ? ' active' : ''));
    btn.type = 'button';
    btn.dataset.statusFilter = def.key;
    if (def.dot) btn.append(node('span', 'dot ' + def.dot + (def.dot === 'running' ? ' pulse' : '')));
    btn.append(node('span', '', def.label), node('span', 'num tnum', def.count));
    btn.addEventListener('click', () => {
      statusFilter = def.key;
      renderOverview();
    });
    frag.append(btn);
  }
  container.replaceChildren(frag);

  const archBtn = $('toggle-archived');
  if (archBtn) {
    const active = includeArchived || statusFilter === 'completed';
    setClass(archBtn, 'active', active);
    if (typeof archBtn.setAttribute === 'function') archBtn.setAttribute('aria-pressed', String(active));
  }
}

function computeFilteredProjection() {
  const projOk = pid => !projectFilter || pid === projectFilter;
  const tasks = allTasks();
  const tasksById = new Map(tasks.map(t => [t.id, t]));
  const business = businessTasksList();

  const urgentItems = [];
  const decisionCards = [];
  const approvalCards = [];
  const runningItems = [];
  const idleItems = [];
  const archivedItems = [];

  if (statusFilter === 'all' || statusFilter === 'attention') {
    for (const dec of openDecisionsList()) {
      if (!projOk(dec.projectId)) continue;
      const biz = businessById(dec.businessTaskId);
      const projName = biz?.project?.name || projectName(dec.projectId);
      const pres = getDecisionPresentation(dec);
      const hit = matchesSearch([
        dec.id,
        dec.title,
        dec.summary,
        dec.recommendation,
        dec.escalationReason,
        pres.categoryLabel,
        pres.list.lead,
        pres.detail.sbar?.situation?.observedPhenomenon,
        pres.detail.sbar?.contrastiveRootCause?.divergence,
        pres.detail.sbar?.ibis?.issue,
        ...(pres.detail.auditDrawer?.technicalFacts || []).map(f => f.label + ' ' + f.value),
        ...(pres.detail.auditDrawer?.sideEffects || []).map(s => s.text),
        ...(pres.detail.auditDrawer?.operationalRisks || []).map(r => r.text),
        dec.businessTaskId,
        biz?.title,
        biz?.display?.refKey,
        biz?.display?.shortTitle,
        projName,
        decisionKindLabel(dec),
      ]);
      if (!hit) continue;
      decisionCards.push({ kind: 'decision', decision: dec, biz, projectName: projName });
    }

    for (const appr of pendingNativeApprovalsList()) {
      if (!projOk(appr.projectId)) continue;
      const biz = appr.businessTaskId ? businessById(appr.businessTaskId) : null;
      const projName = biz?.project?.name || projectName(appr.projectId);
      const hit = matchesSearch([
        appr.id,
        appr.requestId,
        appr.taskId,
        appr.taskTitle,
        appr.prompt,
        appr.method,
        biz?.title,
        biz?.display?.refKey,
        projName,
        '原生审批',
      ]);
      if (!hit) continue;
      approvalCards.push({ kind: 'approval', approval: appr, biz, projectName: projName });
    }
  }
  const approvalActorIds = new Set(approvalCards.map(item => item.approval.taskId));

  for (const biz of business) {
    if (!projOk(biz.projectId)) continue;
    const rollup = businessRollup(biz);
    const projName = biz.project?.name || projectName(biz.projectId);
    const repo = biz.source?.kind === 'issue' ? biz.source.repository : null;
    const d = biz.display;
    const commitHints = (d?.delivery?.commits || []).flatMap(c => [c.shortSha, c.sha, c.repo, c.branch]);
    const bizTextHit = matchesSearch([
      biz.id,
      biz.title,
      d?.refKey,
      d?.shortTitle,
      d?.moduleTag,
      ...(d?.caseTags || []),
      ...commitHints,
      projName,
      businessSourceLabel(biz.source),
      repo,
      biz.owner?.taskId,
      biz.owner?.title,
      rollup.subLabel,
    ]);
    const workers = (biz.workers || []).map(row => tasksById.get(row.id) || row);

    const matchedWorkers = workers.filter(worker => {
      const op = fallbackActorOperational(worker);
      const statusHit = statusFilter === 'all' || op.status === statusFilter;
      const wd = worker.display;
      const textHit = bizTextHit || matchesSearch([
        worker.id,
        worker.title,
        wd?.refKey,
        wd?.shortTitle,
        wd?.roleLabel,
        projName,
        worker.sourceLabel,
        worker.repository,
        worker.execution?.backend,
        worker.execution?.node,
        worker.threadNode,
        worker.execution ? executionRouteLabel(worker.execution) : null,
        worker.execution?.model,
        op.subLabel,
      ]);
      return statusHit && textHit;
    });

    const rollupStatusHit = statusFilter === 'all' || rollup.status === statusFilter;

    if (biz.lifecycle.kind === 'historical') {
      const includeArchivedBiz = (rollupStatusHit && bizTextHit) || matchedWorkers.length > 0;
      if (includeArchivedBiz) {
        archivedItems.push({ kind: 'business', biz, rollup, projectName: projName, workers: matchedWorkers.length ? matchedWorkers : workers });
      }
      continue;
    }

    const includeActiveBiz = (rollupStatusHit && bizTextHit) || matchedWorkers.length > 0;
    if (!includeActiveBiz) continue;

    if (statusFilter === 'completed') continue;

    if (statusFilter === 'attention' || statusFilter === 'failed') {
      for (const worker of matchedWorkers) {
        urgentItems.push({ kind: 'actor', actor: worker, biz, projectName: projName, operational: fallbackActorOperational(worker) });
      }
      continue;
    }

    if (statusFilter === 'running') {
      if (rollup.status === 'running' && (bizTextHit || matchedWorkers.length > 0)) {
        runningItems.push({ kind: 'business', biz, rollup, projectName: projName, workers: matchedWorkers.length ? matchedWorkers : workers });
      } else {
        for (const worker of matchedWorkers) {
          runningItems.push({ kind: 'actor', actor: worker, biz, projectName: projName, operational: fallbackActorOperational(worker) });
        }
      }
      continue;
    }

    if (statusFilter === 'idle') {
      if (rollup.status === 'idle' && (bizTextHit || matchedWorkers.length > 0 || workers.length === 0)) {
        idleItems.push({ kind: 'business', biz, rollup, projectName: projName, workers: matchedWorkers });
      } else {
        for (const worker of matchedWorkers) {
          idleItems.push({ kind: 'actor', actor: worker, biz, projectName: projName, operational: fallbackActorOperational(worker) });
        }
      }
      continue;
    }

    if (rollup.status === 'attention' || rollup.status === 'failed') {
      const visibleWorkers = searchQuery.trim() ? matchedWorkers : workers;
      const flagged = visibleWorkers.filter(w => {
        const s = fallbackActorOperational(w).status;
        return s === 'attention' || s === 'failed';
      });
      for (const worker of flagged) {
        urgentItems.push({ kind: 'actor', actor: worker, biz, projectName: projName, operational: fallbackActorOperational(worker) });
      }
      const runningSiblings = visibleWorkers.filter(w => fallbackActorOperational(w).status === 'running');
      for (const worker of runningSiblings) {
        runningItems.push({ kind: 'actor', actor: worker, biz, projectName: projName, operational: fallbackActorOperational(worker) });
      }
      if (!flagged.length && !runningSiblings.length && !biz.openDecision) {
        for (const worker of visibleWorkers) {
          const op = fallbackActorOperational(worker);
          const entry = { kind: 'actor', actor: worker, biz, projectName: projName, operational: op };
          if (op.status === 'completed') archivedItems.push(entry);
          else idleItems.push(entry);
        }
        if (!visibleWorkers.length && bizTextHit) {
          idleItems.push({ kind: 'business', biz, rollup, projectName: projName, workers: [] });
        }
      }
    } else if (rollup.status === 'running') {
      runningItems.push({ kind: 'business', biz, rollup, projectName: projName, workers: searchQuery.trim() ? matchedWorkers : workers });
    } else {
      idleItems.push({ kind: 'business', biz, rollup, projectName: projName, workers: searchQuery.trim() ? matchedWorkers : workers });
    }
  }

  const legacyWorkers = computeLegacyWorkers(tasks, business);
  for (const worker of legacyWorkers) {
    if (!projOk(worker.projectId)) continue;
    const op = fallbackActorOperational(worker);
    const statusHit = statusFilter === 'all' || op.status === statusFilter;
    const projName = projectName(worker.projectId);
    const wd = worker.display;
    const textHit = matchesSearch([
      worker.id,
      worker.title,
      wd?.refKey,
      wd?.shortTitle,
      projName,
      worker.sourceLabel,
      worker.repository,
      worker.execution?.backend,
      worker.execution?.node,
      worker.threadNode,
      worker.execution ? executionRouteLabel(worker.execution) : null,
      worker.execution?.model,
      op.subLabel,
    ]);
    if (!statusHit || !textHit) continue;

    const entry = { kind: 'actor', actor: worker, biz: null, projectName: projName, operational: op };
    if (op.status === 'attention' || op.status === 'failed') urgentItems.push(entry);
    else if (op.status === 'running') runningItems.push(entry);
    else if (op.status === 'completed') archivedItems.push(entry);
    else idleItems.push(entry);
  }

  const dedupedUrgentActors = urgentItems.filter(entry =>
    !(entry.operational.status === 'attention' && approvalActorIds.has(entry.actor.id)),
  );
  decisionCards.sort((a, b) => (b.decision.updatedAt || 0) - (a.decision.updatedAt || 0) || String(a.decision.id).localeCompare(String(b.decision.id)));
  approvalCards.sort((a, b) => (b.approval.updatedAt || 0) - (a.approval.updatedAt || 0) || String(a.approval.id).localeCompare(String(b.approval.id)));
  dedupedUrgentActors.sort((a, b) => b.operational.rank - a.operational.rank || (b.actor.updatedAt || 0) - (a.actor.updatedAt || 0));
  const itemTime = item => item.kind === 'business' ? (item.biz.updatedAt || 0) : (item.actor.updatedAt || 0);
  runningItems.sort((a, b) => itemTime(b) - itemTime(a));
  idleItems.sort((a, b) => itemTime(b) - itemTime(a));
  archivedItems.sort((a, b) => itemTime(b) - itemTime(a));

  return { decisionCards, approvalCards, urgentItems: dedupedUrgentActors, runningItems, idleItems, archivedItems };
}

/* ==================== Left Task List (Scheme A: Dual-Layer Semantic Rows) ==================== */

function buildUrgentDecisionCard(entry) {
  const { decision: dec, biz, projectName: projName } = entry;
  const pres = getDecisionPresentation(dec);
  const selected = selectedEntity?.kind === 'business' && selectedEntity.id === dec.businessTaskId;
  const busy = inFlightCommands.has('dec:' + dec.id);
  const forcing = Boolean(pres.cognitiveForcing?.active);
  const suppressQuick = Boolean(pres.cognitiveForcing?.suppressListQuickReply);

  const card = node('div', 'urgent-item urgent-decision sev-attention' + (forcing ? ' is-conflict' : '') + (selected ? ' selected' : ''));
  card.dataset.decisionId = dec.id;
  card.dataset.businessTaskId = dec.businessTaskId;
  card.dataset.selectBusiness = dec.businessTaskId;

  const top = node('div', 'urgent-top');
  const topLeft = node('div', 'urgent-top-left');
  topLeft.append(
    createDecisionCategoryBadge(pres, true),
    node('span', 'project-chip', projName),
  );
  const refKey = displayRefKey(biz);
  if (refKey) topLeft.append(node('span', 'id-chip warn', refKey));
  const timeEl = node('span', 'time-cell tnum', relativeTime(dec.updatedAt));
  timeEl.title = formatExactTime(dec.updatedAt);
  top.append(topLeft, timeEl);

  const titleText = stripPlainMd(dec.title) || dec.title;
  const titleEl = node('div', 'urgent-title', titleText);
  titleEl.title = dec.title;
  card.append(top, titleEl);

  const parentTitle = biz ? displayFullTitle(biz) : dec.businessTaskId;
  if (parentTitle && !isRedundantText(parentTitle, titleText)) {
    const parentEl = node('div', 'urgent-parent', '业务任务：' + parentTitle);
    parentEl.title = parentTitle;
    card.append(parentEl);
  }

  if (pres.list.lead) {
    const summaryEl = node('div', 'urgent-reason attention', pres.list.lead);
    summaryEl.title = pres.list.lead;
    card.append(summaryEl);
  }

  if (!suppressQuick && pres.list.recommendation) {
    const recEl = node('div', 'urgent-rec', '推荐：' + pres.list.recommendation);
    recEl.title = pres.list.recommendation;
    card.append(recEl);
  }

  const actions = node('div', 'urgent-actions');
  if (suppressQuick) {
    const inspectBtn = node('button', 'urgent-btn primary', '对比分歧并拍板');
    inspectBtn.type = 'button';
    inspectBtn.dataset.inspectDecision = dec.id;
    inspectBtn.addEventListener('click', event => {
      stopProp(event);
      selectEntity('business', dec.businessTaskId, { tab: 'decision' });
    });
    actions.append(inspectBtn);
  } else {
    const inspectBtn = node('button', 'urgent-btn', '展开详审');
    inspectBtn.type = 'button';
    inspectBtn.dataset.inspectDecision = dec.id;
    inspectBtn.addEventListener('click', event => {
      stopProp(event);
      selectEntity('business', dec.businessTaskId, { tab: 'decision' });
    });
    actions.append(inspectBtn);

    const recommendedOpt = pickRecommendedOption(dec, pres);
    if (isLocalWritable) {
      if (dec.kind === 'review') {
        const approveBtn = node('button', 'urgent-btn primary', busy ? '处理中…' : '一键按推荐批准');
        approveBtn.type = 'button';
        approveBtn.disabled = busy;
        approveBtn.dataset.quickApproveDecision = dec.id;
        approveBtn.addEventListener('click', event => {
          stopProp(event);
          void resolveDecisionCommand(dec, {
            action: 'approve',
            ...(recommendedOpt?.id ? { optionId: recommendedOpt.id } : {}),
          });
        });
        actions.append(approveBtn);
      } else if (pres.list.recommendation || dec.recommendation?.trim() || dec.options?.length) {
        const answerBtn = node('button', 'urgent-btn primary', busy ? '处理中…' : '按推荐答复');
        answerBtn.type = 'button';
        answerBtn.disabled = busy;
        answerBtn.dataset.quickAnswerDecision = dec.id;
        answerBtn.addEventListener('click', event => {
          stopProp(event);
          const noteText = (dec.recommendation || '').trim() || recommendedOpt?.title || '按推荐处理';
          void resolveDecisionCommand(dec, {
            action: 'answer',
            ...(recommendedOpt?.id ? { optionId: recommendedOpt.id } : {}),
            note: noteText,
          });
        });
        actions.append(answerBtn);
      }
    }
  }

  card.append(actions);
  card.addEventListener('click', () => selectEntity('business', dec.businessTaskId, { tab: 'decision' }));
  return card;
}

function buildUrgentApprovalCard(entry) {
  const { approval: appr, biz, projectName: projName } = entry;
  const selected = selectedEntity?.kind === 'actor' && selectedEntity.id === appr.taskId;
  const busy = inFlightCommands.has('appr:' + appr.id);

  const card = node('div', 'urgent-item urgent-native-approval sev-attention' + (selected ? ' selected' : ''));
  card.dataset.approvalId = appr.id;
  card.dataset.taskId = appr.taskId;
  card.dataset.selectActor = appr.taskId;
  if (appr.businessTaskId) card.dataset.businessTaskId = appr.businessTaskId;

  const top = node('div', 'urgent-top');
  const topLeft = node('div', 'urgent-top-left');
  topLeft.append(
    createStatusBadge('attention', appr.kind === 'permissions' ? '原生审批 · 权限' : '原生审批', false),
    node('span', 'project-chip', projName),
  );
  if (appr.method) topLeft.append(node('span', 'micro-pill mono', appr.method));
  const timeEl = node('span', 'time-cell tnum', relativeTime(appr.updatedAt));
  timeEl.title = formatExactTime(appr.updatedAt);
  top.append(topLeft, timeEl);

  const titleEl = node('div', 'urgent-title', appr.taskTitle || appr.taskId);
  titleEl.title = appr.taskTitle || appr.taskId;
  const parentTitle = biz ? displayFullTitle(biz) : ('Worker · ' + formatShortId(appr.taskId));
  const parentEl = node('div', 'urgent-parent', biz ? ('所属任务：' + parentTitle) : parentTitle);
  const promptEl = node('div', 'urgent-reason attention', appr.prompt || appr.method || '等待原生执行确认');
  card.append(top, titleEl, parentEl, promptEl);

  const actions = node('div', 'urgent-actions');
  const inspectBtn = node('button', 'urgent-btn', '查看日志');
  inspectBtn.type = 'button';
  inspectBtn.addEventListener('click', event => {
    stopProp(event);
    selectEntity('actor', appr.taskId);
  });
  actions.append(inspectBtn);

  if (isLocalWritable) {
    const approveBtn = node('button', 'urgent-btn primary', busy ? '处理中…' : '批准执行');
    approveBtn.type = 'button';
    approveBtn.disabled = busy;
    approveBtn.dataset.approveNative = appr.id;
    approveBtn.addEventListener('click', event => {
      stopProp(event);
      void resolveNativeApprovalCommand(appr, 'approve');
    });

    const rejectBtn = node('button', 'urgent-btn danger', '拒绝');
    rejectBtn.type = 'button';
    rejectBtn.disabled = busy;
    rejectBtn.dataset.rejectNative = appr.id;
    rejectBtn.addEventListener('click', event => {
      stopProp(event);
      void resolveNativeApprovalCommand(appr, 'reject');
    });
    actions.append(approveBtn, rejectBtn);
  }

  card.append(actions);
  card.addEventListener('click', () => selectEntity('actor', appr.taskId));
  return card;
}

function buildUrgentItemRow(item) {
  const { actor, biz, projectName: projName, operational: op } = item;
  const selected = selectedEntity?.kind === 'actor' && selectedEntity.id === actor.id;
  const btn = node('button', 'urgent-item sev-' + op.status + (selected ? ' selected' : ''));
  btn.type = 'button';
  btn.dataset.selectActor = actor.id;
  btn.dataset.taskId = actor.id;
  if (biz) btn.dataset.businessTaskId = biz.id;

  const top = node('div', 'urgent-top');
  const topLeft = node('div', 'urgent-top-left');
  topLeft.append(createStatusBadge(op.status, op.subLabel, false), node('span', 'project-chip', projName));
  const refKey = displayRefKey(actor) || displayRefKey(biz);
  if (refKey) {
    topLeft.append(node('span', 'id-chip ' + (op.status === 'failed' ? 'err' : 'warn'), refKey));
  }
  const urgentNodeInfo = resolveWorkerNodeInfo(actor);
  if (urgentNodeInfo && urgentNodeInfo.isRemote) {
    topLeft.append(buildNodeBadge(urgentNodeInfo, 'node-badge-compact'));
  }
  const timeEl = node('span', 'time-cell tnum', relativeTime(actor.updatedAt));
  timeEl.title = formatExactTime(actor.updatedAt);
  top.append(topLeft, timeEl);

  const shortTitle = displayShortTitle(actor);
  const titleEl = node('div', 'urgent-title', shortTitle);
  titleEl.title = displayFullTitle(actor);

  const parentTitle = biz ? displayFullTitle(biz) : '';
  const parentEl = node('div', 'urgent-parent', biz ? ('所属任务：' + parentTitle) : ('独立执行记录 · ' + (actor.sourceLabel || '派单')));
  if (biz) parentEl.title = parentTitle;

  const reasonEl = node('div', 'urgent-reason ' + op.status, conciseActorSummary(actor));
  btn.append(top, titleEl, parentEl, reasonEl);

  const dest = op.guidance?.destinations?.[0];
  if (dest) {
    const destText = '外部去向：' + dest.label + ' · ' + dest.target;
    const destEl = node('div', 'urgent-dest', '↗ ' + destText);
    destEl.title = destText;
    btn.append(destEl);
  }

  btn.addEventListener('click', () => selectEntity('actor', actor.id));
  return btn;
}

function appendTitleHead(main, refKey, shortTitle, fullTitle, status, trustLevel, nodeBadges, stall) {
  const head = node('div', 'compact-row-head');
  if (refKey) {
    const chipCls = 'id-chip' + (status === 'attention' ? ' warn' : status === 'failed' ? ' err' : '');
    head.append(node('span', chipCls, refKey));
  }
  const titleEl = node('span', 'compact-row-title', shortTitle);
  titleEl.title = fullTitle;
  head.append(titleEl);
  if (stall) {
    const sb = buildStallBadge(stall);
    if (sb) head.append(sb);
  }
  if (Array.isArray(nodeBadges)) {
    for (const ni of nodeBadges) {
      if (ni) head.append(buildNodeBadge(ni, 'node-badge-compact'));
    }
  }
  if (trustLevel) {
    const trustPill = node('span', 'trust-pill trust-' + trustLevel, trustLevel);
    trustPill.title = '信任档位：' + trustLevel;
    head.append(trustPill);
  }
  main.append(head);
}

function appendMicroPills(main, chips) {
  const strip = node('div', 'micro-pill-strip');
  for (const chip of chips) {
    const cls = 'micro-pill' + (chip.tone && chip.tone !== 'neutral' ? ' ' + chip.tone : '') + (chip.mono ? ' mono' : '');
    strip.append(node('span', cls, chip.text));
  }
  main.append(strip);
}

function buildCompactRow(item, laneStatus) {
  if (item.kind === 'actor') {
    const { actor, biz, projectName: projName, operational: op } = item;
    const selected = selectedEntity?.kind === 'actor' && selectedEntity.id === actor.id;
    const btn = node('button', 'compact-row' + (laneStatus === 'completed' ? ' archived-row' : '') + (selected ? ' selected' : ''));
    btn.type = 'button';
    btn.dataset.selectActor = actor.id;
    btn.dataset.taskId = actor.id;
    if (biz) btn.dataset.businessTaskId = biz.id;

    const badgeWrap = node('div', 'compact-row-badge');
    badgeWrap.append(createStatusBadge(op.status, op.subLabel, true));

    const main = node('div', 'compact-row-main');
    const actorNodeInfo = resolveWorkerNodeInfo(actor);
    const actorNodeBadges = actorNodeInfo && actorNodeInfo.isRemote ? [actorNodeInfo] : null;
    appendTitleHead(main, displayRefKey(actor) || displayRefKey(biz), displayShortTitle(actor), displayFullTitle(actor), op.status, null, actorNodeBadges, op.stall || null);

    const chips = actor.display?.listChips || [];
    if (chips.length > 0 && laneStatus !== 'idle') {
      appendMicroPills(main, chips);
    } else {
      const subPrefix = biz ? ('[' + displayShortTitle(biz) + '] ') : '';
      const subText = subPrefix + conciseActorSummary(actor);
      const subEl = node('span', 'compact-row-sub', subText);
      subEl.title = subText;
      main.append(subEl);
    }

    const projWrap = node('div', 'compact-row-proj');
    projWrap.append(node('span', 'project-chip', projName));

    const timeEl = node('div', 'time-cell tnum', relativeTime(actor.updatedAt));
    timeEl.title = formatExactTime(actor.updatedAt);

    btn.append(badgeWrap, main, projWrap, timeEl);
    btn.addEventListener('click', () => selectEntity('actor', actor.id));
    return btn;
  }

  const { biz, rollup, projectName: projName, workers } = item;
  const selected = selectedEntity?.kind === 'business' && selectedEntity.id === biz.id;
  const btn = node('button', 'compact-row' + (laneStatus === 'completed' ? ' archived-row' : '') + (selected ? ' selected' : ''));
  btn.type = 'button';
  btn.dataset.selectBusiness = biz.id;
  btn.dataset.businessTaskId = biz.id;

  const badgeWrap = node('div', 'compact-row-badge');
  const badgeSub = rollup.status === 'running' && rollup.counts.running > 0
    ? rollup.counts.running + ' 并发'
    : rollup.subLabel;
  badgeWrap.append(createStatusBadge(rollup.status, badgeSub, true));

  const main = node('div', 'compact-row-main');
  const bizRemoteNodes = collectRemoteWorkerNodes(workers, taskMap());
  appendTitleHead(main, displayRefKey(biz), displayShortTitle(biz), displayFullTitle(biz), rollup.status, biz.trustLevel || 'supervised', bizRemoteNodes.length ? bizRemoteNodes : null, rollup.stall || null);

  const chips = biz.display?.listChips || [];
  if (chips.length > 0 && laneStatus !== 'idle') {
    appendMicroPills(main, chips);
  } else {
    const summary = conciseBusinessSummary(biz, rollup, workers);
    const subEl = node('span', 'compact-row-sub', summary);
    subEl.title = summary;
    main.append(subEl);
  }

  const projWrap = node('div', 'compact-row-proj');
  projWrap.append(node('span', 'project-chip', projName));

  const timeEl = node('div', 'time-cell tnum', relativeTime(biz.updatedAt));
  timeEl.title = formatExactTime(biz.updatedAt);

  btn.append(badgeWrap, main, projWrap, timeEl);
  btn.addEventListener('click', () => selectEntity('business', biz.id));
  return btn;
}

function buildLaneCard(options) {
  const hideWhenEmpty = !options.rows.length && statusFilter === 'all' && !includeArchived;
  const section = node('section', 'lane-card' + (options.urgent ? ' lane-urgent' : '') + (hideWhenEmpty ? ' is-empty-hidden' : ''));
  if (options.id) section.id = options.id;
  const header = node('header', 'lane-header');
  const titleWrap = node('div', 'lane-title');
  titleWrap.append(
    node('span', 'dot ' + options.dot + (options.pulse ? ' pulse' : '')),
    node('span', '', options.title),
    node('span', 'lane-count tnum', options.count),
  );
  header.append(titleWrap, node('span', 'lane-sub', options.subtitle));
  section.append(header);

  const body = node('div', 'lane-body');
  if (options.rows.length) {
    for (const row of options.rows) body.append(row);
  } else {
    body.append(node('div', 'empty-box', options.emptyText));
  }
  section.append(body);
  return section;
}

function renderPrimaryPane() {
  const pane = $('primary-pane');
  if (!pane) return;
  const { decisionCards, approvalCards, urgentItems, runningItems, idleItems, archivedItems } = computeFilteredProjection();
  const urgentRows = [
    ...decisionCards.map(buildUrgentDecisionCard),
    ...approvalCards.map(buildUrgentApprovalCard),
    ...urgentItems.map(buildUrgentItemRow),
  ];

  const grid = node('div', 'scheme-b-grid');
  const leftCol = node('div', 'triage-col');
  leftCol.append(buildLaneCard({
    id: 'lane-urgent',
    urgent: true,
    dot: 'attention',
    pulse: false,
    title: '立即关注 · 人工介入 & 执行失败',
    count: urgentRows.length,
    subtitle: '待拍板 / 审批 / 异常置顶',
    rows: urgentRows,
    emptyText: '当前无人工介入或执行失败告警',
  }));

  const rightCol = node('div', 'triage-col');
  rightCol.append(buildLaneCard({
    id: 'lane-running',
    urgent: false,
    dot: 'running',
    pulse: true,
    title: '正在推进 · 活跃执行中',
    count: runningItems.length,
    subtitle: '点击右侧原地看摘要与实时日志',
    rows: runningItems.map(item => buildCompactRow(item, 'running')),
    emptyText: '当前无活跃执行中的工作单元',
  }));

  rightCol.append(buildLaneCard({
    id: 'lane-idle',
    urgent: false,
    dot: 'idle',
    pulse: false,
    title: '空闲待命 · 等待输入 / 定时唤醒 / 待归档',
    count: idleItems.length,
    subtitle: '低打扰监控',
    rows: idleItems.map(item => buildCompactRow(item, 'idle')),
    emptyText: '当前无空闲待命项',
  }));

  if (archivedItems.length > 0 || statusFilter === 'completed' || includeArchived) {
    const details = node('details', 'secondary-section');
    details.id = 'lane-archived';
    const shouldOpen = statusFilter === 'completed' || includeArchived
      ? true
      : (archiveDisclosureOpen !== null ? archiveDisclosureOpen : false);
    details.open = shouldOpen;
    details.addEventListener('toggle', () => {
      if (statusFilter !== 'completed' && !includeArchived) {
        archiveDisclosureOpen = details.open;
      }
    });
    const summary = node('summary', '');
    const left = node('span', 'sec-sum-left');
    left.append(node('span', '', '已交付 / 已终止归档'), node('span', 'lane-count tnum', archivedItems.length));
    summary.append(left, node('span', 'sec-note', '交付简报归档'));
    details.append(summary);

    const list = node('div', 'archived-list');
    if (archivedItems.length) {
      for (const item of archivedItems) list.append(buildCompactRow(item, 'completed'));
    } else {
      list.append(node('div', 'empty-box', '当前无已归档业务任务'));
    }
    details.append(list);
    rightCol.append(details);
  }

  grid.append(leftCol, rightCol);
  pane.replaceChildren(grid);
}

function renderOverview(force = false) {
  syncProjectFilterOptions();
  renderViewModeControls();
  const key = JSON.stringify([
    snapshot?.projects,
    snapshot?.businessTasks,
    snapshot?.tasks,
    snapshot?.unassociatedWorkers,
    snapshot?.openDecisions,
    snapshot?.recentDecisions,
    snapshot?.pendingNativeApprovals,
    snapshot?.deliveryQueues,
    snapshot?.intakeRulesConfigured,
    deliveryQueueCollapsed,
    selectedEntity,
    statusFilter,
    projectFilter,
    searchQuery,
    includeArchived,
    snapshotStale,
    viewMode,
    [...inFlightCommands],
  ]);
  if (!force && key === primaryRenderKey) return;
  primaryRenderKey = key;
  renderCoordinatorStrip();
  renderDeliveryQueueStrip();
  if (typeof cpSyncTopbarStates === 'function') cpSyncTopbarStates(resolveDrawerTarget());
  renderKpiFilters();
  if (viewMode === 'focus') {
    renderFocusInbox(force);
  } else {
    renderPrimaryPane();
  }
}

function currentTask() {
  if (!selectedId) return null;
  return allTasks().find(task => task.id === selectedId) || detail?.task || null;
}

function resolveFocusWorker(biz) {
  if (!biz || !biz.workers?.length) return null;
  const tasksById = taskMap();
  const workers = biz.workers.map(row => tasksById.get(row.id) || row);
  workers.sort((a, b) => fallbackActorOperational(b).rank - fallbackActorOperational(a).rank || (b.updatedAt || 0) - (a.updatedAt || 0));
  return workers[0] || null;
}

function renderGuidanceSlot(target) {
  const slot = $('drawer-guidance-slot');
  if (!slot) return;

  const actor = target.kind === 'actor' ? target.actor : target.focusWorker;
  const op = actor ? fallbackActorOperational(actor) : null;
  const rawGuidance = op?.guidance || null;
  const guidance = rawGuidance && (target.kind === 'actor' || (target.rollup && (target.rollup.status === 'attention' || target.rollup.status === 'failed')))
    ? rawGuidance
    : null;
  const matchingApproval = findPendingApprovalForTarget(target);
  const approvalBusy = matchingApproval ? inFlightCommands.has('appr:' + matchingApproval.id) : false;
  const recoverBusy = actor ? inFlightCommands.has('rec:' + actor.id) : false;
  const showHistoryUnavailable = Boolean(selectedId && detail?.history?.kind === 'unavailable');
  const stall = op?.stall || (target.kind === 'business' ? (target.rollup?.stall || null) : null);
  const nextKey = JSON.stringify([
    target.kind,
    target.kind === 'actor' ? target.actor.id : target.biz.id,
    guidance,
    stall,
    isLocalWritable,
    actor ? Boolean(actor.threadId) : false,
    recoverBusy,
    matchingApproval ? [matchingApproval.id, matchingApproval.updatedAt, approvalBusy] : null,
    showHistoryUnavailable ? detail.history.kind : '',
    showHistoryUnavailable ? (detail.history.reason || '') : '',
  ]);
  if (nextKey === drawerGuidanceKey) return;
  drawerGuidanceKey = nextKey;

  const frag = document.createDocumentFragment();

  if (guidance) {
    const isFailed = guidance.kind === 'failed';
    const box = node('div', 'guidance-banner ' + (isFailed ? 'failed' : 'attention'));
    const head = node('div', 'guidance-head');
    head.append(node('span', '', (isFailed ? '✕ ' : '⚠ ') + guidance.headline));
    const cardDest = (guidance.destinations || []).find(dest => dest.cardId);
    if (cardDest) {
      const cardMeta = '#' + cardDest.cardId + (cardDest.expiresAt ? ' · 截止 ' + formatExactTime(cardDest.expiresAt) : '');
      head.append(node('span', 'guidance-meta', cardMeta));
    }
    box.append(head);

    if (guidance.prompt) {
      const promptWrap = node('div', 'guidance-body md-body');
      promptWrap.append(renderSafeMarkdown(guidance.prompt, { streaming: false }));
      box.append(promptWrap);
    }

    if (guidance.destinations && guidance.destinations.length > 0) {
      const destList = node('div', 'guidance-dest-list');
      for (const dest of guidance.destinations) {
        const destRow = node('div', 'guidance-dest-box');
        const info = node('div', 'guidance-dest-info');
        info.append(
          node('span', 'guidance-dest-label', '外部去向 · ' + dest.label),
          node('span', 'guidance-dest-target', dest.target),
        );
        const actions = node('div', 'guidance-actions');
        const copyVal = dest.chatId || dest.target;
        const copyBtn = node('button', 'dest-btn', '复制去向');
        copyBtn.type = 'button';
        copyBtn.addEventListener('click', () => copyText(copyVal, '已复制外部去向：' + copyVal));
        actions.append(copyBtn);

        const safeUrl = safeHttpUrl(dest.url);
        if (safeUrl) {
          const link = node('a', 'dest-btn', dest.kind === 'source-link' ? '查看来源 ↗' : '打开外部群 ↗');
          link.href = safeUrl;
          link.target = '_blank';
          link.rel = 'noreferrer';
          actions.append(link);
        }
        destRow.append(info, actions);
        destList.append(destRow);
      }
      box.append(destList);
    }

    if (isLocalWritable && matchingApproval) {
      const actionBar = node('div', 'guidance-local-actions');
      const approveBtn = node('button', 'decision-btn primary', approvalBusy ? '处理中…' : '批准执行');
      approveBtn.type = 'button';
      approveBtn.disabled = approvalBusy;
      approveBtn.dataset.drawerApproveNative = matchingApproval.id;
      approveBtn.addEventListener('click', () => {
        void resolveNativeApprovalCommand(matchingApproval, 'approve');
      });

      const rejectBtn = node('button', 'decision-btn danger', '拒绝');
      rejectBtn.type = 'button';
      rejectBtn.disabled = approvalBusy;
      rejectBtn.dataset.drawerRejectNative = matchingApproval.id;
      rejectBtn.addEventListener('click', () => {
        void resolveNativeApprovalCommand(matchingApproval, 'reject');
      });
      actionBar.append(approveBtn, rejectBtn);
      box.append(actionBar);
      box.append(node('div', 'readonly-note', '🔓 本机命令通道：可直接批准或拒绝该原生请求，处理后将自动同步关闭任务群卡片。'));
    } else if (isLocalWritable && isFailed && actor) {
      const hasUncertainEmptyThread = !actor.threadId && /操作结果不确定/.test(guidance.prompt || '');
      const actionBar = node('div', 'guidance-local-actions');
      const recoverBtn = node('button', 'decision-btn primary', recoverBusy ? '恢复中…' : (hasUncertainEmptyThread ? '解除未决锁并恢复' : '恢复执行'));
      recoverBtn.type = 'button';
      recoverBtn.disabled = recoverBusy;
      recoverBtn.dataset.drawerRecoverActor = actor.id;
      recoverBtn.addEventListener('click', () => {
        if (typeof recoverActorCommand === 'function') {
          void recoverActorCommand(actor, hasUncertainEmptyThread);
        }
      });
      actionBar.append(recoverBtn);
      box.append(actionBar);
      box.append(node('div', 'readonly-note', hasUncertainEmptyThread
        ? '🔓 本机命令通道：确认原线程为空且未残留后，可点击上方按钮解除未决锁并继续消化信箱中的待处理消息。'
        : '🔓 本机命令通道：可点击上方按钮复位恢复预算并继续执行，或直接在下方输入框发送新指令。'));
    } else if (isLocalWritable) {
      box.append(node('div', 'readonly-note', '🔓 本机命令通道：可在下方输入框补充指令，或前往上述外部去向处理。'));
    } else {
      box.append(node('div', 'readonly-note', '🔒 只读边界：观测台不提供直接批准、驳回、派单或重试按钮，请前往上述外部去向完成处置。'));
    }
    frag.append(box);
  }

  if (stall) {
    const stallCls = stall.level === 'hard_warn' ? 'stall-hard' : stall.level === 'interrupted' ? 'stall-interrupted' : 'stall-warn';
    const stallBox = node('div', 'guidance-banner ' + stallCls);
    const stallHead = node('div', 'guidance-head');
    const icon = stall.level === 'hard_warn' ? '⛔ ' : stall.level === 'interrupted' ? '⏸ ' : '⚠ ';
    stallHead.append(
      node('span', '', icon + '看门狗提醒 · ' + (stall.label || '疑似卡顿')),
      node('span', 'guidance-meta tnum', '持续 ' + formatStallDuration(stall.idleMs) + (stall.lastActivityAt ? (' · 最近活动 ' + formatClock(stall.lastActivityAt)) : '')),
    );
    stallBox.append(stallHead);
    if (stall.detail) {
      stallBox.append(node('p', 'guidance-body guidance-body-compact', stall.detail));
    }
    if (stall.stuckTool?.label) {
      const toolInfo = '未结束工具：' + stall.stuckTool.label + (stall.stuckTool.text ? ('（' + stall.stuckTool.text + '）') : '');
      stallBox.append(node('div', 'readonly-note mono', toolInfo));
    }
    frag.append(stallBox);
  }

  if (selectedId && detail?.history?.kind === 'unavailable') {
    const hist = node('div', 'guidance-banner stale-history');
    const head = node('div', 'guidance-head');
    head.append(node('span', '', 'ⓘ 执行历史局部降级'), node('span', 'guidance-meta', '执行历史暂不可用'));
    hist.append(head, node('p', 'guidance-body guidance-body-compact', (detail.history.reason || '执行历史暂不可用') + '；业务消息与诊断仍可查阅。'));
    frag.append(hist);
  }

  slot.replaceChildren(frag);
}

function parsePlanEventToView(event, actor) {
  if (!event || event.kind !== 'plan_update' || typeof event.text !== 'string') return null;
  try {
    const parsed = JSON.parse(event.text);
    if (!parsed || !Array.isArray(parsed.steps) || parsed.steps.length === 0) return null;
    const op = actor ? fallbackActorOperational(actor) : null;
    const stall = op?.stall || null;
    const isAllCompleted = parsed.totalCount > 0 && parsed.pendingCount === 0 && parsed.inProgressCount === 0 && parsed.failedCount === 0;
    const hasActiveStep = parsed.currentStepIndex !== null && parsed.currentStepIndex !== undefined;
    const isActiveStall = op?.status === 'running' && stall && (stall.level === 'warn' || stall.level === 'hard_warn');
    const stalled = Boolean(isActiveStall && (hasActiveStep || !isAllCompleted));
    return {
      threadId: event.threadId,
      turnId: event.turnId ?? null,
      explanation: parsed.explanation ?? null,
      steps: parsed.steps,
      totalCount: parsed.totalCount,
      completedCount: parsed.completedCount,
      inProgressCount: parsed.inProgressCount,
      pendingCount: parsed.pendingCount,
      skippedCount: parsed.skippedCount,
      failedCount: parsed.failedCount,
      currentStepIndex: parsed.currentStepIndex ?? null,
      currentStepTitle: parsed.currentStepTitle ?? null,
      currentStepStartedAt: parsed.currentStepStartedAt ?? null,
      updatedAt: parsed.updatedAt || event.createdAt || Date.now(),
      isAllCompleted,
      hasActiveStep,
      stalled,
      stallLevel: stalled && stall ? stall.level : null,
      stallLabel: stalled && stall ? stall.label : null,
      stallDetail: stalled && stall ? stall.detail : null,
    };
  } catch {
    return null;
  }
}

function resolvePlanForTarget(target) {
  const actor = target?.kind === 'actor' ? target.actor : target?.focusWorker;
  if (!actor) return null;
  const override = livePlanOverrides.get(actor.id);
  const candidate = (override && (!actor.threadId || override.threadId === actor.threadId))
    ? override
    : (selectedId === actor.id && detail?.currentPlan ? detail.currentPlan : (actor.currentPlan || null));
  if (!candidate || !Array.isArray(candidate.steps) || candidate.steps.length === 0) return null;
  const op = fallbackActorOperational(actor);
  const stall = op?.stall || null;
  const isActiveStall = op?.status === 'running' && stall && (stall.level === 'warn' || stall.level === 'hard_warn');
  const stalled = Boolean(candidate.stalled || (isActiveStall && (candidate.hasActiveStep || !candidate.isAllCompleted)));
  return {
    ...candidate,
    stalled,
    stallLevel: stalled ? (candidate.stallLevel || stall?.level || 'warn') : null,
    stallLabel: stalled ? (candidate.stallLabel || stall?.label || '疑似卡顿') : null,
  };
}

function renderTodoDock(target) {
  const dock = $('todo-dock');
  if (!dock) return;
  if (target && target.kind === 'business' && drawerTab === 'overview' && Array.isArray(target.biz?.workers) && target.biz.workers.length > 0) {
    drawerTodoKey = null;
    dock.hidden = true;
    dock.replaceChildren();
    return;
  }
  const plan = resolvePlanForTarget(target);
  if (!plan) {
    drawerTodoKey = null;
    dock.hidden = true;
    dock.replaceChildren();
    return;
  }
  const nextKey = JSON.stringify([plan.threadId, plan.turnId, plan.updatedAt, plan.completedCount, plan.totalCount, plan.currentStepIndex, plan.stalled, plan.stallLevel, plan.steps, todoDockCollapsed]);
  if (nextKey === drawerTodoKey && !dock.hidden) return;
  drawerTodoKey = nextKey;

  dock.hidden = false;
  dock.className = 'todo-dock'
    + (plan.isAllCompleted ? ' is-complete' : '')
    + (plan.stalled ? (plan.stallLevel === 'hard_warn' ? ' is-hard-stalled' : ' is-stalled') : '');

  const pct = plan.totalCount > 0 ? Math.min(100, Math.round((plan.completedCount / plan.totalCount) * 100)) : 0;
  const head = node('button', 'todo-dock-head');
  head.type = 'button';
  head.setAttribute('aria-expanded', todoDockCollapsed ? 'false' : 'true');

  const titleWrap = node('span', 'todo-dock-title');
  titleWrap.append(node('span', '', plan.isAllCompleted ? '✓ 执行计划' : '☑ 执行计划'));
  if (plan.currentStepTitle) {
    titleWrap.append(node('span', 'todo-dock-active-step', '· ' + plan.currentStepTitle));
  }
  const metaWrap = node('span', 'todo-dock-meta tnum');
  if (plan.stalled) {
    const sb = buildStallBadge({ level: plan.stallLevel || 'warn', label: plan.stallLabel || '疑似卡顿', idleMs: 0, detail: plan.stallDetail || '' });
    if (sb) metaWrap.append(sb);
  }
  metaWrap.append(
    node('span', '', plan.completedCount + '/' + plan.totalCount),
    node('span', '', todoDockCollapsed ? '▸' : '▾'),
  );
  head.append(titleWrap, metaWrap);
  head.addEventListener('click', () => {
    todoDockCollapsed = !todoDockCollapsed;
    drawerTodoKey = null;
    renderTodoDock(resolveDrawerTarget());
  });

  const bar = node('div', 'todo-dock-bar');
  const fill = node('div', 'todo-dock-bar-fill');
  fill.style.width = pct + '%';
  bar.append(fill);

  const frag = document.createDocumentFragment();
  frag.append(head, bar);
  if (!todoDockCollapsed) {
    const list = node('ol', 'todo-dock-list');
    plan.steps.forEach((step, idx) => {
      const isStalledStep = plan.stalled && (step.status === 'in_progress' || idx === plan.currentStepIndex);
      const li = node(
        'li',
        'todo-step status-' + step.status + (isStalledStep ? (' todo-step-stalled' + (plan.stallLevel === 'hard_warn' ? ' hard' : '')) : ''),
      );
      const icon = step.status === 'completed' ? '✓'
        : step.status === 'in_progress' ? (isStalledStep ? '⚠' : '●')
        : step.status === 'failed' ? '✕'
        : step.status === 'skipped' ? '—'
        : '○';
      li.append(node('span', 'todo-step-icon', icon), node('span', '', step.title));
      list.append(li);
    });
    frag.append(list);
    if (plan.explanation) {
      frag.append(node('div', 'todo-dock-explanation', plan.explanation));
    }
  }
  dock.replaceChildren(frag);
}

function renderDirectChatStrip(target) {
  const strip = $('direct-chat-strip');
  if (!strip) return;
  const chats = target?.kind === 'actor' && selectedId === target.actor.id && Array.isArray(detail?.directChat)
    ? detail.directChat
    : [];
  if (!chats.length) {
    drawerDirectChatKey = null;
    strip.hidden = true;
    strip.replaceChildren();
    return;
  }
  const recent = chats.slice(-6);
  const nextKey = JSON.stringify([target.actor.id, recent.map(m => [m.id, m.status, m.text.length]), directChatExpanded]);
  if (nextKey === drawerDirectChatKey && !strip.hidden) return;
  drawerDirectChatKey = nextKey;

  strip.hidden = false;
  const head = node('button', 'direct-chat-head');
  head.type = 'button';
  head.setAttribute('aria-expanded', directChatExpanded ? 'true' : 'false');
  const lastMsg = recent[recent.length - 1];
  const preview = lastMsg ? ((lastMsg.role === 'user' ? '你：' : '回复：') + lastMsg.text.replace(/\s+/g, ' ').slice(0, 52)) : '';
  head.append(
    node('span', '', '💬 直接问答（' + chats.length + ' 条）' + (preview ? (' · ' + preview) : '')),
    node('span', '', directChatExpanded ? '收起 ▾' : '展开 ▸'),
  );
  head.addEventListener('click', () => {
    directChatExpanded = !directChatExpanded;
    drawerDirectChatKey = null;
    renderDirectChatStrip(resolveDrawerTarget());
  });

  const frag = document.createDocumentFragment();
  frag.append(head);
  if (directChatExpanded) {
    const list = node('div', 'direct-chat-list');
    for (const msg of recent) {
      const item = node('div', 'direct-chat-item role-' + msg.role);
      const chanLabel = msg.channel === 'dashboard' ? '看板' : msg.channel === 'feishu' ? '飞书' : '';
      const metaText = (msg.role === 'user' ? '用户提问' : '代理回复') + (chanLabel ? (' · ' + chanLabel) : '') + (msg.createdAt ? (' · ' + formatClock(msg.createdAt)) : '');
      item.append(
        node('div', 'direct-chat-item-meta tnum', metaText),
        node('div', 'direct-chat-item-text', msg.text.length > 480 ? (msg.text.slice(0, 480) + '…') : msg.text),
      );
      list.append(item);
    }
    frag.append(list);
  }
  strip.replaceChildren(frag);
}

function buildTrustDialElement(biz) {
  const trustLevel = biz?.trustLevel || 'supervised';
  const trustSource = biz?.trustSource === 'manual_override' ? '手动覆盖' : '项目默认';
  const busy = biz ? inFlightCommands.has('trust:' + biz.id) : false;

  if (!isLocalWritable || !biz) {
    const pill = node('span', 'trust-pill trust-' + trustLevel, '信任: ' + trustLevel + ' · ' + trustSource);
    pill.title = '当前为只读模式，不支持切换信任档位';
    return pill;
  }

  const wrap = node('div', 'trust-dial-wrap');
  wrap.append(node('span', 'trust-dial-label', '信任档位'));
  const dial = node('div', 'trust-dial');
  dial.setAttribute('role', 'group');
  dial.setAttribute('aria-label', '单任务信任档位');
  for (const level of ['auto', 'supervised', 'manual']) {
    const btn = node('button', 'trust-seg-btn trust-' + level + (trustLevel === level ? ' active' : ''), level);
    btn.type = 'button';
    btn.disabled = busy;
    btn.dataset.trustLevel = level;
    btn.title = level === 'auto'
      ? 'auto：充分信任 AI 自主推进并按项目配置直接收口，仅在遇歧义、高风险或边界问题时升级人工拍板'
      : level === 'supervised'
        ? 'supervised：关键方案与合并节点经人工拍板确认'
        : 'manual：严格人工把关，每个关键阶段均需确认';
    btn.setAttribute('aria-pressed', String(trustLevel === level));
    btn.addEventListener('click', event => {
      stopProp(event);
      void updateBusinessTaskTrustCommand(biz, level);
    });
    dial.append(btn);
  }
  wrap.append(dial, node('span', 'trust-source-tag', trustSource));
  return wrap;
}

function renderTrustSlot(target) {
  const slot = $('drawer-trust-slot');
  if (!slot) return;
  if (target.kind !== 'business') {
    slot.hidden = true;
    if (drawerTrustKey !== 'hidden') {
      drawerTrustKey = 'hidden';
      slot.replaceChildren();
    }
    return;
  }
  slot.hidden = false;
  const biz = target.biz;
  const busy = inFlightCommands.has('trust:' + biz.id);
  const nextKey = JSON.stringify([biz.id, biz.trustLevel || 'supervised', biz.trustSource || 'project_default', isLocalWritable, busy]);
  if (nextKey === drawerTrustKey) return;
  drawerTrustKey = nextKey;
  slot.replaceChildren(buildTrustDialElement(biz));
}

function buildDecisionContextStrip(decision, biz, plainTitle, sbar, headerSourceUrl) {
  const ctxLinks = [];
  const seenLinkUrls = new Set();
  if (headerSourceUrl) seenLinkUrls.add(headerSourceUrl);
  const deliveryLinks = Array.isArray(biz?.display?.delivery?.links) ? biz.display.delivery.links : [];
  for (const entry of deliveryLinks) {
    const url = typeof entry === 'string' ? safeHttpUrl(entry) : safeHttpUrl(entry?.url);
    if (!url || seenLinkUrls.has(url)) continue;
    seenLinkUrls.add(url);
    ctxLinks.push({ url, label: typeof entry === 'object' ? (entry.label || null) : null });
  }
  const deliveryIssueUrl = safeHttpUrl(biz?.display?.delivery?.issue?.url);
  if (deliveryIssueUrl && !seenLinkUrls.has(deliveryIssueUrl)) {
    seenLinkUrls.add(deliveryIssueUrl);
    ctxLinks.push({ url: deliveryIssueUrl, label: biz.display.delivery.issue.label || null });
  }
  const rawSourceText = biz?.source ? businessSourceText(biz.source) : '';
  const sourceAttachments = biz?.source?.kind === 'manual' && Array.isArray(biz.source.attachments) ? biz.source.attachments : [];
  const obsText = sbar.situation?.observedPhenomenon || '';
  const sourceRedundant = !rawSourceText
    || isRedundantText(rawSourceText, plainTitle)
    || (obsText && isRedundantText(rawSourceText, obsText));
  const showSourceInline = (!sourceRedundant && Boolean(rawSourceText)) || sourceAttachments.length > 0;
  const businessContextText = sbar.situation?.businessContext || null;

  if (!businessContextText && ctxLinks.length === 0 && !showSourceInline) return null;

  const ctxStrip = node('div', 'decision-context-strip');
  ctxStrip.dataset.decisionSection = 'business-context';
  if (businessContextText) {
    ctxStrip.append(node('div', 'decision-context-text', businessContextText));
  }
  if (ctxLinks.length > 0) {
    const linkRow = node('div', 'decision-context-links');
    for (const link of ctxLinks) {
      linkRow.append(makeExternalRefChip(link.url, link.label));
    }
    ctxStrip.append(linkRow);
  }
  if (showSourceInline) {
    const sourceDetails = node('details', 'decision-source-inline');
    sourceDetails.open = false;
    sourceDetails.dataset.decisionSourceInline = 'true';
    const sourceSum = node('summary', 'decision-source-summary');
    sourceSum.append(node('span', 'disclosure-caret', '▸'), node('span', '', '查看原始工单 / 任务背景'));
    sourceDetails.append(sourceSum);
    const sourceBody = node('div', 'decision-source-body');
    if (rawSourceText) {
      sourceBody.append(node('div', 'kv-source-body', rawSourceText));
    }
    if (sourceAttachments.length > 0) {
      const attachWrap = node('div', 'attachment-list');
      for (const att of sourceAttachments) {
        attachWrap.append(node('span', 'ref-pill', (att.kind === 'image' ? '图片' : '文件') + ' · ' + (att.name || att.key)));
      }
      sourceBody.append(attachWrap);
    }
    if (headerSourceUrl) {
      const linkNote = node('div', 'kv-note');
      linkNote.append(makeExternalRefChip(headerSourceUrl, '查看原始外部链接'));
      sourceBody.append(linkNote);
    }
    sourceDetails.append(sourceBody);
    ctxStrip.append(sourceDetails);
  }
  return ctxStrip;
}

function buildDecisionSituationSection(sbar) {
  const obsText = sbar.situation?.observedPhenomenon || '';
  const cues = Array.isArray(sbar.situation?.scenarioCues) ? sbar.situation.scenarioCues : [];
  if (!obsText && cues.length === 0 && !sbar.legacySummary) return null;

  const sSection = node('section', 'decision-sbar-section sbar-s');
  sSection.dataset.decisionSection = 'situation';
  const sHead = node('div', 'decision-sbar-head');
  sHead.append(
    node('span', 'decision-sbar-badge tone-s', 'S · L1 态势感知'),
    node('span', 'decision-sbar-title', '观测到的业务现象'),
  );
  sSection.append(sHead);
  if (obsText) {
    sSection.append(node('p', 'decision-sbar-text', obsText));
  }
  if (cues.length > 0) {
    const cuesWrap = node('div', 'decision-cues-wrap');
    cuesWrap.append(node('div', 'decision-block-kicker', '关键场景线索'));
    const cueList = node('ul', 'decision-cue-list');
    for (const cue of cues) {
      cueList.append(node('li', '', cue));
    }
    cuesWrap.append(cueList);
    sSection.append(cuesWrap);
  }
  if (sbar.legacySummary) {
    const legacyMd = node('div', 'decision-legacy-md md-body');
    legacyMd.append(renderSafeMarkdown(sbar.legacySummary, { streaming: false }));
    sSection.append(legacyMd);
  }
  return sSection;
}

function buildDecisionContrastiveSection(contrastive) {
  if (!contrastive) return null;

  const bSection = node('section', 'decision-sbar-section sbar-b');
  bSection.dataset.decisionSection = 'contrastive';
  const bHead = node('div', 'decision-sbar-head');
  bHead.append(
    node('span', 'decision-sbar-badge tone-b', 'B · L2 对比根因'),
    node('span', 'decision-sbar-title', '同一场景下的实现与口径分叉'),
  );
  bSection.append(bHead);

  const scenarioBar = node('div', 'decision-contrast-scenario');
  scenarioBar.append(
    node('span', 'decision-contrast-kicker', '同一场景：'),
    node('span', '', contrastive.scenario),
  );
  bSection.append(scenarioBar);

  const cGrid = node('div', 'decision-contrast-grid');
  const curCol = node('div', 'decision-contrast-col is-current');
  curCol.append(node('div', 'decision-contrast-col-label', '现行实现'), node('div', 'decision-contrast-col-body', contrastive.currentBehavior));
  const expCol = node('div', 'decision-contrast-col is-expected');
  expCol.append(node('div', 'decision-contrast-col-label', '预期口径'), node('div', 'decision-contrast-col-body', contrastive.expectedBehavior));
  cGrid.append(curCol, expCol);
  bSection.append(cGrid);

  const divBar = node('div', 'decision-contrast-divergence');
  divBar.append(
    node('span', 'decision-contrast-kicker', '分叉根因'),
    node('span', '', contrastive.divergence),
  );
  bSection.append(divBar);
  return bSection;
}

function buildDecisionIbisSection(ibis) {
  if (!ibis) return null;

  const aSection = node('section', 'decision-sbar-section sbar-a');
  aSection.dataset.decisionSection = 'ibis';
  const aHead = node('div', 'decision-sbar-head has-meta');
  const aHeadLeft = node('div', 'decision-sbar-head-left');
  aHeadLeft.append(
    node('span', 'decision-sbar-badge tone-a', 'A · L2 IBIS 评估'),
    node('span', 'decision-sbar-title', '分歧立场与正反证据'),
  );
  const snapshotPill = node('span', 'decision-snapshot-pill', '证据快照：' + (ibis.evidenceSnapshotLabel || '未标注'));
  snapshotPill.dataset.decisionSnapshot = 'true';
  aHead.append(aHeadLeft, snapshotPill);
  aSection.append(aHead);

  const issueBar = node('div', 'decision-ibis-issue');
  issueBar.append(
    node('span', 'decision-contrast-kicker', '核心分歧：'),
    node('span', '', ibis.issue),
  );
  aSection.append(issueBar);

  const appendEvidenceGroup = (posCard, items, toneCls, titleText) => {
    if (!Array.isArray(items) || items.length === 0) return;
    const group = node('div', 'decision-evidence-group');
    group.append(node('div', 'decision-evidence-kicker ' + toneCls, titleText));
    const list = node('ul', 'decision-evidence-list ' + toneCls);
    for (const ev of items) list.append(node('li', '', ev));
    group.append(list);
    posCard.append(group);
  };

  const ibisPositions = Array.isArray(ibis.positions) ? ibis.positions : [];
  const ibisGrid = node('div', 'decision-ibis-grid' + (ibisPositions.length <= 1 ? ' is-single' : ''));
  for (const pos of ibisPositions) {
    const posCard = node('div', 'decision-ibis-card');
    posCard.append(
      node('div', 'decision-ibis-label', pos.label),
      node('div', 'decision-ibis-stance', pos.stance),
    );
    appendEvidenceGroup(posCard, pos.supportingEvidence, 'is-pro', '支持证据');
    appendEvidenceGroup(posCard, pos.opposingEvidence, 'is-con', '反对 / 制约证据');
    ibisGrid.append(posCard);
  }
  aSection.append(ibisGrid);

  const unvBox = node('div', 'decision-unverified-box');
  unvBox.dataset.decisionSection = 'unverified-boundaries';
  unvBox.append(node('div', 'decision-block-kicker', '未核查边界'));
  if (Array.isArray(ibis.unverifiedBoundaries) && ibis.unverifiedBoundaries.length > 0) {
    const unvList = node('ul', 'decision-unverified-list');
    for (const bound of ibis.unverifiedBoundaries) {
      unvList.append(node('li', '', bound));
    }
    unvBox.append(unvList);
  } else {
    unvBox.append(node('div', 'decision-unverified-empty', '已声明：本次核查无未覆盖边界'));
  }
  aSection.append(unvBox);
  return aSection;
}

function buildDecisionOptionsSection(decision, pres, recDisc, projectedOptions, draft, isOpen, busy, onOptionSelect) {
  const forcing = Boolean(pres.cognitiveForcing?.active);
  const hasCollapsedRec = recDisc.collapsedByDefault && Boolean(recDisc.text || recDisc.recommendedOptionTitle);
  const hasVisibleRec = !recDisc.collapsedByDefault && Boolean(recDisc.text);
  if (projectedOptions.length === 0 && !hasCollapsedRec && !hasVisibleRec && !(forcing && isOpen)) return null;

  const rSection = node('section', 'decision-sbar-section sbar-r');
  rSection.dataset.decisionSection = 'options';
  const rHead = node('div', 'decision-sbar-head');
  const rTitle = isOpen && isLocalWritable
    ? (forcing ? '备选方案与后果（请主动选择）' : '候选方案与后果')
    : '候选方案与后果';
  rHead.append(
    node('span', 'decision-sbar-badge tone-r', 'R · L3 后果推演'),
    node('span', 'decision-sbar-title', rTitle),
  );
  rSection.append(rHead);

  if (forcing && isOpen && pres.cognitiveForcing?.reason) {
    const forcingNotice = node('div', 'decision-forcing-notice', pres.cognitiveForcing.reason);
    forcingNotice.dataset.cognitiveForcing = 'true';
    rSection.append(forcingNotice);
  }

  if (projectedOptions.length > 0) {
    const optList = node('div', 'decision-option-list');
    const selectedOptId = isOpen ? draft.optionId : (decision.resolutionOption || '');
    const optionButtons = [];

    for (const opt of projectedOptions) {
      const isSelected = selectedOptId === opt.id;
      const optBtn = node('button', 'decision-option-card' + (isSelected ? ' selected' : ''));
      optBtn.type = 'button';
      optBtn.disabled = !isOpen || !isLocalWritable || busy;
      optBtn.dataset.decisionOption = opt.id;
      optBtn.setAttribute('aria-pressed', String(isSelected));
      const radio = node('span', 'decision-option-radio');
      const textWrap = node('span', 'decision-option-text');
      const titleRow = node('span', 'decision-option-title-row');
      titleRow.append(node('span', 'decision-option-title', forcing ? opt.neutralTitle : opt.title));
      if (!forcing && opt.isRecommended) {
        titleRow.append(node('span', 'micro-pill ok', '推荐'));
      }
      textWrap.append(titleRow);

      if (opt.businessConsequence || opt.engineeringConsequence) {
        const cGrid = node('span', 'decision-consequence-grid');
        if (opt.businessConsequence) {
          const bizRow = node('span', 'decision-consequence-row is-biz');
          bizRow.append(node('span', 'decision-consequence-tag is-biz', '业务后果'), node('span', 'decision-consequence-text', opt.businessConsequence));
          cGrid.append(bizRow);
        }
        if (opt.engineeringConsequence) {
          const engRow = node('span', 'decision-consequence-row is-eng');
          engRow.append(node('span', 'decision-consequence-tag is-eng', '工程后果'), node('span', 'decision-consequence-text', opt.engineeringConsequence));
          cGrid.append(engRow);
        }
        textWrap.append(cGrid);
      }

      if (opt.description) {
        textWrap.append(node('span', 'decision-option-desc', opt.description));
      }
      optBtn.append(radio, textWrap);
      optionButtons.push({ id: opt.id, btn: optBtn });
      if (isOpen && isLocalWritable) {
        optBtn.addEventListener('click', () => {
          draft.optionId = opt.id;
          for (const entry of optionButtons) {
            setClass(entry.btn, 'selected', entry.id === opt.id);
            entry.btn.setAttribute('aria-pressed', String(entry.id === opt.id));
          }
          if (onOptionSelect) onOptionSelect();
        });
      }
      optList.append(optBtn);
    }
    rSection.append(optList);
  }

  if (hasCollapsedRec) {
    const recDetails = node('details', 'decision-rec-disclosure');
    recDetails.open = false;
    recDetails.dataset.decisionSection = 'recommendation-disclosure';
    const recSummary = node('summary', 'decision-rec-summary');
    const recSumLeft = node('span', 'disclosure-sum-left');
    recSumLeft.append(node('span', 'disclosure-caret', '▸'), node('span', '', '按需展开代理推荐意见'));
    recSummary.append(recSumLeft, node('span', 'decision-audit-tag', '默认折叠 · 避免锚定偏差'));
    recDetails.append(recSummary);
    const recBody = node('div', 'decision-rec-body');
    if (recDisc.recommendedOptionTitle) {
      recBody.append(node('div', 'decision-rec-picked', '代理倾向方案：' + recDisc.recommendedOptionTitle));
    }
    if (recDisc.text) {
      const recMd = node('div', 'md-body');
      recMd.append(renderSafeMarkdown(recDisc.text, { streaming: false }));
      recBody.append(recMd);
    }
    recDetails.append(recBody);
    rSection.append(recDetails);
  } else if (hasVisibleRec) {
    const recBlock = node('div', 'decision-block rec');
    recBlock.dataset.decisionSection = 'recommendation';
    recBlock.append(node('div', 'decision-block-kicker', '代理建议'));
    const recMd = node('div', 'md-body');
    recMd.append(renderSafeMarkdown(recDisc.text, { streaming: false }));
    recBlock.append(recMd);
    rSection.append(recBlock);
  }

  return rSection;
}

function buildDecisionArtifactsBlock(decision, biz) {
  const artifactPaths = [];
  const seenArtKeys = new Set();
  const pushArtifactPath = rawPath => {
    const clean = String(rawPath || '').trim();
    if (!clean) return;
    const key = normalizeArtifactDedupeKey(clean);
    if (seenArtKeys.has(key)) return;
    seenArtKeys.add(key);
    artifactPaths.push(clean);
  };
  for (const artPath of (Array.isArray(decision.artifacts) ? decision.artifacts : [])) pushArtifactPath(artPath);
  for (const art of (Array.isArray(biz?.display?.artifacts) ? biz.display.artifacts : [])) {
    pushArtifactPath(art?.relativePath || art?.rawPath);
  }
  if (artifactPaths.length === 0) return null;

  const artBlock = node('div', 'decision-block');
  artBlock.append(node('div', 'decision-block-kicker', '关联托管产物（点击只读预览）'));
  const artList = node('div', 'decision-artifacts');
  for (const artPath of artifactPaths) {
    artList.append(makeDecisionArtifactChip(artPath));
  }
  artBlock.append(artList);
  return artBlock;
}

function buildDecisionAuditDrawer(decision, biz, audit) {
  const auditDrawerEl = node('details', 'decision-audit-drawer');
  auditDrawerEl.open = false;
  auditDrawerEl.dataset.decisionSection = 'audit-drawer';
  const auditSummary = node('summary', 'decision-audit-summary');
  const auditSumLeft = node('span', 'decision-audit-summary-left');
  auditSumLeft.append(
    node('span', 'disclosure-caret', '▸'),
    node('span', '', '引擎审计与技术溯源'),
    node('span', 'decision-audit-tag', '默认折叠'),
  );
  auditSummary.append(auditSumLeft);
  if (Array.isArray(audit.summaryBadges) && audit.summaryBadges.length > 0) {
    const badgeRow = node('span', 'decision-audit-badges');
    for (const b of audit.summaryBadges) {
      badgeRow.append(node('span', 'micro-pill', b));
    }
    auditSummary.append(badgeRow);
  }
  auditDrawerEl.append(auditSummary);

  const auditBody = node('div', 'decision-audit-body');
  if (audit.escalationTier || audit.escalationReason) {
    const escSub = node('div', 'decision-audit-sub');
    escSub.dataset.auditSubsection = 'escalation';
    escSub.append(node('div', 'decision-block-kicker', '自动档升级分级原因'));
    const escRow = node('div', 'decision-audit-esc-row');
    if (audit.escalationTier) escRow.append(node('span', 'micro-pill warn', audit.escalationTier));
    if (audit.escalationReason) escRow.append(node('span', 'decision-callout-text', audit.escalationReason));
    escSub.append(escRow);
    auditBody.append(escSub);
  }

  const allAuditRisks = [
    ...(Array.isArray(audit.sideEffects) ? audit.sideEffects.map(se => ({ kind: 'side_effect', ...se })) : []),
    ...(Array.isArray(audit.operationalRisks) ? audit.operationalRisks : []),
  ];
  if (allAuditRisks.length > 0) {
    const seSub = node('div', 'decision-audit-sub');
    seSub.dataset.auditSubsection = 'side-effects';
    seSub.append(node('div', 'decision-block-kicker', '外部副作用与待决风险清单'));
    const list = node('ul', 'decision-tagged-list');
    for (const r of allAuditRisks) {
      const li = node('li', '');
      const isHigh = r.severity === 'high';
      const tagLabel = (r.label || DECISION_RISK_KIND_LABELS[r.kind] || r.kind) + (isHigh ? ' · 高' : '');
      const tagCls = 'decision-tag kind-' + r.kind + (isHigh ? ' high' : '');
      li.append(node('span', tagCls, tagLabel), node('span', 'decision-tag-text', r.text));
      list.append(li);
    }
    seSub.append(list);
    auditBody.append(seSub);
  }

  const hasCodeClues = (audit.codeSymbols?.length || 0) + (audit.commitHashes?.length || 0) + (audit.testNames?.length || 0) > 0;
  if (hasCodeClues) {
    const clueSub = node('div', 'decision-audit-sub');
    clueSub.dataset.auditSubsection = 'code-clues';
    clueSub.append(node('div', 'decision-block-kicker', '代码符号 / 提交哈希 / 单测线索'));
    const addClueRow = (label, items) => {
      if (!items || !items.length) return;
      const row = node('div', 'decision-clue-row');
      row.append(node('span', 'decision-clue-label', label));
      const chips = node('div', 'decision-clue-chips');
      for (const item of items) {
        chips.append(node('code', 'decision-clue-chip mono', item));
      }
      row.append(chips);
      clueSub.append(row);
    };
    addClueRow('代码符号', audit.codeSymbols);
    addClueRow('提交哈希', audit.commitHashes);
    addClueRow('单测 / 用例', audit.testNames);
    auditBody.append(clueSub);
  }

  const hasTechDetails = (audit.verification?.length || 0) + (audit.changes?.length || 0) + (audit.technicalFacts?.length || 0) > 0;
  if (hasTechDetails) {
    const techSub = node('div', 'decision-audit-sub');
    techSub.dataset.auditSubsection = 'technical-details';
    if (Array.isArray(audit.verification) && audit.verification.length > 0) {
      techSub.append(node('div', 'decision-block-kicker', '验证结果'));
      const vList = node('ul', 'decision-tagged-list');
      for (const v of audit.verification) {
        const li = node('li', '');
        const statusLabel = v.statusLabel || DECISION_VERIFICATION_STATUS_LABELS[v.status] || v.status;
        const textWrap = node('span', 'decision-tag-text');
        textWrap.append(node('span', 'decision-verify-label', v.label));
        if (v.detail) textWrap.append(node('span', 'decision-verify-detail', ' · ' + v.detail));
        li.append(node('span', 'decision-tag verify-' + v.status, statusLabel), textWrap);
        vList.append(li);
      }
      techSub.append(vList);
    }
    if (Array.isArray(audit.changes) && audit.changes.length > 0) {
      techSub.append(node('div', 'decision-block-kicker', '改动要点'));
      const cList = node('ul', 'decision-tagged-list');
      for (const c of audit.changes) {
        const li = node('li', '');
        li.append(node('span', 'decision-tag', c.label), node('span', 'decision-tag-text', c.text));
        cList.append(li);
      }
      techSub.append(cList);
    }
    if (Array.isArray(audit.technicalFacts) && audit.technicalFacts.length > 0) {
      techSub.append(node('div', 'decision-block-kicker', '上下文事实'));
      const grid = node('dl', 'decision-facts-grid');
      for (const f of audit.technicalFacts) {
        const item = node('div', 'decision-fact-item');
        const dt = node('dt', 'decision-fact-label', f.label);
        const valCls = 'decision-fact-value' + (f.mono ? ' mono' : '') + (f.tone && f.tone !== 'neutral' ? ' tone-' + f.tone : '');
        item.append(dt, node('dd', valCls, f.value));
        grid.append(item);
      }
      techSub.append(grid);
    }
    auditBody.append(techSub);
  }

  const metaSub = node('div', 'decision-audit-sub');
  metaSub.dataset.auditSubsection = 'meta';
  metaSub.append(node('div', 'decision-block-kicker', '内部审计元信息'));
  const metaGrid = node('dl', 'decision-facts-grid');
  const addMetaFact = (label, val, mono) => {
    const item = node('div', 'decision-fact-item');
    item.append(node('dt', 'decision-fact-label', label), node('dd', 'decision-fact-value' + (mono ? ' mono' : ''), val));
    metaGrid.append(item);
  };
  addMetaFact('决策 ID', decision.id, true);
  addMetaFact('版本', 'v' + decision.version, true);
  if (biz) addMetaFact('信任档位', biz.trustLevel || 'supervised', true);
  metaSub.append(metaGrid);
  auditBody.append(metaSub);

  auditDrawerEl.append(auditBody);
  return auditDrawerEl;
}

function buildDecisionActionBar(decision, pres, projectedOptions, draft, recommendedOptId, forcing, busy) {
  if (!isLocalWritable) {
    const roNote = node('div', 'decision-action-bar');
    roNote.append(node('div', 'readonly-note', '🔒 局域网只读模式：当前仅可查看待拍板方案与产物，请在本机 127.0.0.1:8787 或飞书卡片完成提交。'));
    return { element: roNote, syncSelection: () => {} };
  }

  const actionBar = node('div', 'decision-action-bar');
  const noteInput = node('textarea', 'decision-note-input');
  noteInput.value = draft.note || '';
  noteInput.disabled = busy;
  noteInput.placeholder = forcing
    ? '补充拍板依据、限定条件或打回原因（请先主动点选上方方案）…'
    : decision.kind === 'question'
      ? '输入答复内容（直接按推荐答复时可选填）…'
      : '微调意见 / 答复 / 打回原因（点击「带意见批准」时必填）…';
  noteInput.setAttribute('aria-label', '微调意见、答复或打回原因');
  noteInput.addEventListener('input', () => {
    draft.note = noteInput.value;
  });
  actionBar.append(noteInput);

  let reviewApproveBtn = null;
  let reviewSelectedHint = null;
  const btnRow = node('div', 'decision-action-row');
  if (decision.kind === 'review') {
    const rejectBtn = node('button', 'decision-btn danger', '打回重做');
    rejectBtn.type = 'button';
    rejectBtn.disabled = busy;
    rejectBtn.dataset.decisionAction = 'reject';
    rejectBtn.addEventListener('click', () => {
      const noteText = draft.note.trim();
      void resolveDecisionCommand(decision, {
        action: 'reject',
        ...(noteText ? { note: noteText } : {}),
      });
    });

    const editsBtn = node('button', 'decision-btn accent', '带意见批准');
    editsBtn.type = 'button';
    editsBtn.disabled = busy;
    editsBtn.dataset.decisionAction = 'approve_with_edits';
    editsBtn.addEventListener('click', () => {
      if (forcing && projectedOptions.length > 0 && !draft.optionId) {
        showToast('请先主动点击上方任一候选方案后再提交');
        return;
      }
      const noteText = draft.note.trim();
      if (!noteText) {
        showToast('请先输入微调意见后再点击「带意见批准」');
        if (typeof noteInput.focus === 'function') noteInput.focus();
        return;
      }
      void resolveDecisionCommand(decision, {
        action: 'approve_with_edits',
        ...(draft.optionId ? { optionId: draft.optionId } : {}),
        note: noteText,
      });
    });

    const approveBtn = node(
      'button',
      'decision-btn primary',
      busy ? '提交中…' : reviewApproveButtonLabel(decision, draft.optionId, recommendedOptId, pres),
    );
    approveBtn.type = 'button';
    approveBtn.disabled = busy;
    approveBtn.dataset.decisionAction = 'approve';
    reviewApproveBtn = approveBtn;
    approveBtn.addEventListener('click', () => {
      if (forcing && projectedOptions.length > 0 && !draft.optionId) {
        showToast('请先主动点击上方任一候选方案后再提交');
        return;
      }
      const noteText = draft.note.trim();
      if (noteText) {
        showToast('检测到你已填写意见，请点击「带意见批准」提交');
        if (typeof noteInput.focus === 'function') noteInput.focus();
        return;
      }
      void resolveDecisionCommand(decision, {
        action: 'approve',
        ...(draft.optionId ? { optionId: draft.optionId } : {}),
      });
    });

    btnRow.append(rejectBtn, editsBtn, approveBtn);
  } else {
    if (!forcing && (decision.recommendation?.trim() || projectedOptions.length > 0)) {
      const recBtn = node('button', 'decision-btn accent', '按推荐答复');
      recBtn.type = 'button';
      recBtn.disabled = busy;
      recBtn.dataset.decisionAction = 'answer_recommended';
      recBtn.addEventListener('click', () => {
        const pickedOpt = (decision.options || []).find(o => o.id === draft.optionId) || decision.options?.[0];
        const noteText = draft.note.trim() || (decision.recommendation || '').trim() || pickedOpt?.title || '按推荐处理';
        void resolveDecisionCommand(decision, {
          action: 'answer',
          ...(pickedOpt?.id ? { optionId: pickedOpt.id } : {}),
          note: noteText,
        });
      });
      btnRow.append(recBtn);
    }

    const answerBtn = node('button', 'decision-btn primary', busy ? '提交中…' : (forcing ? '提交拍板答复' : '提交答复'));
    answerBtn.type = 'button';
    answerBtn.disabled = busy;
    answerBtn.dataset.decisionAction = 'answer';
    answerBtn.addEventListener('click', () => {
      const noteText = draft.note.trim();
      if (forcing) {
        if (!draft.optionId && !noteText) {
          showToast('请先主动选择一个方案或填写明确拍板意见');
          if (typeof noteInput.focus === 'function') noteInput.focus();
          return;
        }
      } else if (!noteText && !draft.optionId) {
        showToast('请先输入答复内容或选择一个选项');
        if (typeof noteInput.focus === 'function') noteInput.focus();
        return;
      }
      void resolveDecisionCommand(decision, {
        action: 'answer',
        ...(draft.optionId ? { optionId: draft.optionId } : {}),
        ...(noteText ? { note: noteText } : {}),
      });
    });
    btnRow.append(answerBtn);
  }

  if (projectedOptions.length > 0 && (decision.kind === 'review' || forcing)) {
    const footer = node('div', 'decision-action-footer');
    reviewSelectedHint = node(
      'span',
      'decision-selected-hint',
      reviewSelectedHintText(decision, draft.optionId, recommendedOptId, pres),
    );
    footer.append(reviewSelectedHint, btnRow);
    actionBar.append(footer);
  } else {
    actionBar.append(btnRow);
  }

  return {
    element: actionBar,
    syncSelection: () => {
      if (reviewApproveBtn && !busy) {
        reviewApproveBtn.textContent = reviewApproveButtonLabel(decision, draft.optionId, recommendedOptId, pres);
      }
      if (reviewSelectedHint) {
        reviewSelectedHint.textContent = reviewSelectedHintText(decision, draft.optionId, recommendedOptId, pres);
      }
    },
  };
}

function buildDecisionCardElement(decision, biz) {
  const isOpen = decision.status === 'open';
  const busy = inFlightCommands.has('dec:' + decision.id);
  const pres = getDecisionPresentation(decision);
  const detail = pres.detail;
  const forcing = Boolean(pres.cognitiveForcing?.active);
  const suppressDefault = Boolean(pres.cognitiveForcing?.suppressDefaultSelection);
  const sbar = detail.sbar || {
    isStructured: false,
    situation: { observedPhenomenon: '', scenarioCues: [], businessContext: null },
    contrastiveRootCause: null,
    ibis: null,
    legacySummary: null,
  };
  const recDisc = detail.recommendationDisclosure || {
    text: '',
    recommendedOptionId: null,
    recommendedOptionTitle: null,
    collapsedByDefault: forcing,
  };
  const audit = detail.auditDrawer || {
    escalationReason: null,
    escalationTier: null,
    codeSymbols: [],
    commitHashes: [],
    testNames: [],
    sideEffects: [],
    operationalRisks: [],
    technicalFacts: [],
    changes: [],
    verification: [],
    summaryBadges: [],
    hasContent: false,
  };
  const projectedOptions = Array.isArray(detail.options) ? detail.options : [];
  const defaultOpt = suppressDefault ? null : pickRecommendedOption(decision, pres);
  const recommendedOptId = recDisc.recommendedOptionId || decision.options?.[0]?.id || '';
  const draft = decisionDrafts.get(decision.id) || {
    optionId: defaultOpt?.id || '',
    note: '',
  };
  if (!decisionDrafts.has(decision.id)) {
    decisionDrafts.set(decision.id, draft);
  }

  const card = node('article', 'decision-card' + (isOpen ? ' is-open' : '') + (forcing ? ' is-conflict' : ''));
  card.dataset.decisionCard = decision.id;

  const head = node('div', 'decision-card-head');
  const headLeft = node('div', 'decision-head-left');
  headLeft.append(
    createDecisionCategoryBadge(pres, isOpen),
    node('span', 'micro-pill ' + (pres.statusTone || (isOpen ? 'warn' : 'ok')), decisionStatusLabel(decision, pres)),
  );
  const headerSourceUrl = biz?.source?.kind === 'issue' ? safeHttpUrl(biz.source.url) : null;
  if (headerSourceUrl) {
    headLeft.append(makeExternalRefChip(headerSourceUrl, '#' + biz.source.number));
  }
  const timeEl = node('span', 'meta-muted tnum', formatExactTime(decision.updatedAt));
  head.append(headLeft, timeEl);
  card.append(head);

  const body = node('div', 'decision-card-body');
  const plainTitle = stripPlainMd(decision.title) || decision.title;
  body.append(node('h3', 'decision-title', plainTitle));

  let actionBarControls = null;
  const sections = [
    buildDecisionContextStrip(decision, biz, plainTitle, sbar, headerSourceUrl),
    buildDecisionSituationSection(sbar),
    buildDecisionContrastiveSection(sbar.contrastiveRootCause),
    buildDecisionIbisSection(sbar.ibis),
    buildDecisionOptionsSection(decision, pres, recDisc, projectedOptions, draft, isOpen, busy, () => actionBarControls?.syncSelection()),
    buildDecisionArtifactsBlock(decision, biz),
    buildDecisionAuditDrawer(decision, biz, audit),
  ];
  for (const sec of sections) {
    if (sec) body.append(sec);
  }

  if (!isOpen) {
    const receipt = node('div', 'decision-receipt-box' + (pres.statusTone === 'ok' ? '' : ' closed-muted'));
    receipt.append(node('strong', '', decisionStatusLabel(decision, pres)));
    if (decision.resolutionOption) {
      const optMatch = projectedOptions.find(o => o.id === decision.resolutionOption) || (decision.options || []).find(o => o.id === decision.resolutionOption);
      const optTitle = optMatch ? (forcing ? (optMatch.neutralTitle || stripRecommendationSuffix(optMatch.title)) : optMatch.title) : decision.resolutionOption;
      receipt.append(node('span', '', '选定方案：' + optTitle));
    }
    if (decision.resolutionNote) {
      receipt.append(node('span', '', '批注 / 答复：' + decision.resolutionNote));
    }
    if (decision.resolvedChannel || decision.resolvedActor) {
      receipt.append(node('span', 'meta-muted', '来源：' + (decision.resolvedChannel || '未知') + (decision.resolvedActor ? ' · ' + decision.resolvedActor : '') + (decision.resolvedAt ? ' · ' + formatExactTime(decision.resolvedAt) : '')));
    }
    body.append(receipt);
  }

  card.append(body);

  if (isOpen) {
    actionBarControls = buildDecisionActionBar(decision, pres, projectedOptions, draft, recommendedOptId, forcing, busy);
    if (typeof cpBuildDecisionCustomControls === 'function') {
      const customBar = cpBuildDecisionCustomControls(decision, biz, busy);
      if (customBar) actionBarControls.element.append(customBar);
    }
    card.append(actionBarControls.element);
  }

  return card;
}

function renderDecisionView(target) {
  const container = $('decision-view');
  if (!container) return;
  if (target.kind !== 'business') {
    if (decisionViewKey !== 'empty') {
      decisionViewKey = 'empty';
      container.replaceChildren();
    }
    return;
  }

  const biz = target.biz;
  const openDec = biz.openDecision || null;
  const cachedDec = cachedDecisionForBusiness(biz.id);
  const recentDecs = (biz.recentDecisions || []).filter(d => !openDec || d.id !== openDec.id);
  if (cachedDec && (!openDec || openDec.id !== cachedDec.id) && !recentDecs.some(d => d.id === cachedDec.id)) {
    recentDecs.unshift(cachedDec);
  }
  const openBusy = openDec ? inFlightCommands.has('dec:' + openDec.id) : false;

  const nextKey = JSON.stringify([
    biz.id,
    biz.trustLevel || 'supervised',
    openDec ? [openDec.id, openDec.version, openDec.status, openDec.updatedAt] : null,
    recentDecs.map(d => [d.id, d.version, d.status, d.updatedAt]),
    isLocalWritable,
    openBusy,
  ]);
  if (nextKey === decisionViewKey) return;
  decisionViewKey = nextKey;

  const stack = node('div', 'decision-stack');
  if (openDec) {
    stack.append(buildDecisionCardElement(openDec, biz));
  }
  if (recentDecs.length > 0) {
    if (openDec) {
      stack.append(node('div', 'biz-section-head', '历史决策记录（' + recentDecs.length + '）'));
    }
    const histList = node('div', 'decision-history-list');
    for (const dec of recentDecs) {
      histList.append(buildDecisionCardElement(dec, biz));
    }
    stack.append(histList);
  }
  if (!openDec && recentDecs.length === 0) {
    stack.append(node('div', 'empty-box empty-box-dashed', '该业务任务暂无待决策或历史拍板记录。'));
  }
  container.replaceChildren(stack);
}

function formatApprovalMethodLabel(method) {
  const raw = String(method || '').trim();
  if (raw === 'item/commandExecution/requestApproval') return '命令行执行授权';
  if (raw === 'item/fileChange/requestApproval') return '文件变更授权';
  return '执行权限确认';
}

function renderFocusInbox(force = false) {
  const pane = $('focus-inbox-pane');
  const railFocusBody = $('rail-focus-body');
  if (!pane || viewMode !== 'focus') return;

  const queue = computeAttentionQueue();
  const prevSelectedKey = focusSelectedKey;
  if (!queue.some(item => item.key === focusSelectedKey)) {
    focusSelectedKey = queue[0]?.key || null;
  }
  if (prevSelectedKey && focusSelectedKey !== prevSelectedKey) {
    closeArtifactSheet();
  }
  const selectedItem = queue.find(item => item.key === focusSelectedKey) || null;
  const selectedBusy = selectedItem
    ? inFlightCommands.has((selectedItem.kind === 'decision' ? 'dec:' : 'appr:') + (selectedItem.kind === 'decision' ? selectedItem.decision.id : selectedItem.approval.id))
    : false;
  const selectedTrustBusy = selectedItem?.biz ? inFlightCommands.has('trust:' + selectedItem.biz.id) : false;

  const tasks = allTasks();
  const runningCount = tasks.filter(t => t.role === 'worker' && fallbackActorOperational(t).status === 'running').length;
  const deliveryCount = (Array.isArray(snapshot?.deliveryQueues) ? snapshot.deliveryQueues : [])
    .reduce((sum, q) => sum + Number(q?.totalPendingCount || 0), 0);
  const projectList = Array.isArray(snapshot?.projects) ? snapshot.projects : [];
  const tasksById = taskMap();
  const onlineCoords = projectList.filter(p => {
    const coord = tasksById.get(p.coordinatorTaskId);
    if (!coord) return false;
    const st = fallbackActorOperational(coord).status;
    return st === 'running' || st === 'idle' || st === 'attention';
  }).length;

  const nextKey = JSON.stringify([
    queue.map(item => item.kind === 'decision'
      ? [item.key, item.decision.version, item.decision.updatedAt, item.biz?.trustLevel || '']
      : [item.key, item.approval.updatedAt]),
    focusSelectedKey,
    isLocalWritable,
    selectedBusy,
    selectedTrustBusy,
    queue.length === 0 ? runningCount : 0,
    queue.length === 0 ? deliveryCount : 0,
    queue.length === 0 ? onlineCoords : 0,
  ]);
  if (!force && nextKey === focusInboxKey) {
    reconcileWorkbenchShell();
    return;
  }
  focusInboxKey = nextKey;

  if (!queue.length) {
    closeArtifactSheet();
    if (railFocusBody) railFocusBody.replaceChildren();
    const emptyWrap = node('div', 'focus-detail-col');
    const zero = node('div', 'focus-empty-zero');
    zero.append(
      node('span', 'focus-zero-badge', '✓ 待拍板事项已全部清零'),
      node('h2', 'focus-zero-title', '当前没有需要您拍板的决策或审批'),
      node('p', 'focus-zero-sub', '所有待人工确认事项已处理完毕。您可以继续专注当前工作，或切回全景态势查看后台任务进展。'),
    );
    const pulseGrid = node('div', 'focus-zero-pulse');
    const pulseItems = [
      { label: '运行中任务', value: runningCount },
      { label: '待合批队列', value: deliveryCount },
      { label: '在线协调者', value: onlineCoords },
    ];
    for (const p of pulseItems) {
      const card = node('div', 'focus-pulse-card');
      card.append(
        node('span', 'focus-pulse-num tnum', String(p.value)),
        node('span', 'focus-pulse-label', p.label),
      );
      pulseGrid.append(card);
    }
    const backBtn = node('button', 'decision-btn primary', '返回全景态势');
    backBtn.type = 'button';
    backBtn.dataset.backToPanorama = 'true';
    backBtn.addEventListener('click', () => setViewMode('panorama'));
    zero.append(pulseGrid, backBtn);
    emptyWrap.replaceChildren(zero);
    pane.replaceChildren(emptyWrap);
    reconcileWorkbenchShell();
    return;
  }

  const queueCol = node('aside', 'focus-queue-col');
  queueCol.id = 'focus-queue-col';
  queueCol.setAttribute('aria-label', '待拍板队列');
  const queueHead = node('div', 'focus-queue-head');
  const queueHeadLeft = node('div', 'focus-queue-head-left');
  queueHeadLeft.append(node('span', '', '待拍板队列'));
  const queueHeadActions = node('div', 'focus-queue-head-actions');
  const queueCloseBtn = node('button', 'icon-btn icon-btn-close', '✕');
  queueCloseBtn.type = 'button';
  queueCloseBtn.id = 'focus-queue-close-btn';
  queueCloseBtn.title = '收起待拍板队列';
  queueCloseBtn.setAttribute('aria-label', '收起待拍板队列');
  queueCloseBtn.addEventListener('click', () => {
    if (isNarrowRailViewport()) {
      railUserOpen = false;
      reconcileWorkbenchShell();
    } else {
      setFocusQueueOpen(false);
    }
  });
  queueHeadActions.append(node('span', 'lane-count tnum', queue.length), queueCloseBtn);
  queueHead.append(queueHeadLeft, queueHeadActions);

  const queueList = node('div', 'focus-queue-list');
  for (const item of queue) {
    const active = item.key === focusSelectedKey;
    const row = node('button', 'focus-queue-item' + (active ? ' active' : ''));
    row.type = 'button';
    row.dataset.focusItemKey = item.key;

    const rowTop = node('div', 'urgent-top');
    const rowTopLeft = node('div', 'urgent-top-left');
    if (item.kind === 'decision') {
      const dec = item.decision;
      const pres = getDecisionPresentation(dec);
      const qTitle = stripPlainMd(dec.title) || dec.title;
      rowTopLeft.append(
        createDecisionCategoryBadge(pres, true),
        node('span', 'project-chip', projectName(dec.projectId)),
      );
      const qRefKey = displayRefKey(item.biz);
      if (qRefKey) rowTopLeft.append(node('span', 'id-chip warn', qRefKey));
      rowTop.append(rowTopLeft, node('span', 'time-cell tnum', relativeTime(dec.updatedAt)));
      row.append(rowTop, node('div', 'urgent-title', qTitle));
      const bizShort = item.biz ? displayShortTitle(item.biz) : '';
      if (bizShort && !isRedundantText(bizShort, qTitle)) {
        row.append(node('div', 'urgent-parent', bizShort));
      }
      if (pres.list.lead) {
        const leadEl = node('div', 'urgent-reason attention', pres.list.lead);
        leadEl.title = pres.list.lead;
        row.append(leadEl);
      }
    } else {
      const appr = item.approval;
      rowTopLeft.append(
        createStatusBadge('attention', appr.kind === 'permissions' ? '权限确认' : '执行审批', true),
        node('span', 'project-chip', projectName(appr.projectId)),
      );
      rowTop.append(rowTopLeft, node('span', 'time-cell tnum', relativeTime(appr.updatedAt)));
      row.append(
        rowTop,
        node('div', 'urgent-title', appr.taskTitle || appr.taskId),
        node('div', 'urgent-parent', formatApprovalMethodLabel(appr.method)),
      );
    }
    row.addEventListener('click', () => {
      closeArtifactSheet();
      focusSelectedKey = item.key;
      if (isNarrowRailViewport()) railUserOpen = false;
      renderFocusInbox(true);
    });
    queueList.append(row);
  }
  queueCol.append(queueHead, queueList);
  if (railFocusBody) railFocusBody.replaceChildren(queueCol);

  const detailCol = node('section', 'focus-detail-col');
  const detailScroll = node('div', 'focus-detail-scroll');

  if (selectedItem?.kind === 'decision') {
    const dec = selectedItem.decision;
    const biz = selectedItem.biz;
    const topBar = node('div', 'focus-detail-top');
    const topInfo = node('div', 'urgent-top-left');
    const restoreQueueBtn = node('button', 'icon-btn icon-btn-text', '展开待拍板队列 (' + queue.length + ')');
    restoreQueueBtn.type = 'button';
    restoreQueueBtn.id = 'focus-queue-restore-btn';
    restoreQueueBtn.hidden = focusQueueUserOpen;
    restoreQueueBtn.addEventListener('click', () => {
      if (isNarrowRailViewport()) {
        railUserOpen = true;
        reconcileWorkbenchShell();
      } else {
        setFocusQueueOpen(true);
      }
    });
    topInfo.append(
      restoreQueueBtn,
      node('span', 'project-chip', projectName(dec.projectId)),
      node('span', 'meta-muted', biz ? displayFullTitle(biz) : dec.businessTaskId),
    );
    const openDrawerBtn = node('button', 'icon-btn icon-btn-text', '在全景中查看 ↗');
    openDrawerBtn.type = 'button';
    openDrawerBtn.addEventListener('click', () => {
      selectEntity('business', dec.businessTaskId, { tab: 'decision' });
    });
    topInfo.append(openDrawerBtn);
    topBar.append(topInfo);
    if (biz) topBar.append(buildTrustDialElement(biz));
    detailScroll.append(topBar, buildDecisionCardElement(dec, biz));
  } else if (selectedItem?.kind === 'approval') {
    const appr = selectedItem.approval;
    const topBar = node('div', 'focus-detail-top');
    const topInfo = node('div', 'urgent-top-left');
    const restoreQueueBtn = node('button', 'icon-btn icon-btn-text', '展开待拍板队列 (' + queue.length + ')');
    restoreQueueBtn.type = 'button';
    restoreQueueBtn.id = 'focus-queue-restore-btn';
    restoreQueueBtn.hidden = focusQueueUserOpen;
    restoreQueueBtn.addEventListener('click', () => {
      if (isNarrowRailViewport()) {
        railUserOpen = true;
        reconcileWorkbenchShell();
      } else {
        setFocusQueueOpen(true);
      }
    });
    topInfo.append(
      restoreQueueBtn,
      createStatusBadge('attention', appr.kind === 'permissions' ? '执行审批 · 权限' : '执行审批', false),
      node('span', 'project-chip', projectName(appr.projectId)),
    );
    const openLogBtn = node('button', 'icon-btn icon-btn-text', '在全景中查看 ↗');
    openLogBtn.type = 'button';
    openLogBtn.addEventListener('click', () => {
      selectEntity('actor', appr.taskId);
    });
    topBar.append(topInfo, openLogBtn);
    detailScroll.append(topBar);

    const card = node('article', 'decision-card is-open');
    const body = node('div', 'decision-card-body');
    body.append(node('h3', 'decision-title', appr.taskTitle || appr.taskId));
    const mBlk = node('div', 'decision-block');
    mBlk.append(node('div', 'decision-block-kicker', '授权类型'), node('div', '', formatApprovalMethodLabel(appr.method)));
    if (appr.method) {
      const tech = node('details', 'approval-tech-details');
      tech.append(node('summary', '', '查看技术详情'), node('code', '', appr.method));
      mBlk.append(tech);
    }
    body.append(mBlk);
    const pBlk = node('div', 'decision-block');
    pBlk.append(node('div', 'decision-block-kicker', '请求详情'));
    const pMd = node('div', 'md-body');
    pMd.append(renderSafeMarkdown(appr.prompt || '', { streaming: false }));
    pBlk.append(pMd);
    body.append(pBlk);
    card.append(body);

    const actionBar = node('div', 'decision-action-bar');
    if (isLocalWritable) {
      const busy = inFlightCommands.has('appr:' + appr.id);
      const row = node('div', 'decision-action-row');
      const rejectBtn = node('button', 'decision-btn danger', '拒绝');
      rejectBtn.type = 'button';
      rejectBtn.disabled = busy;
      rejectBtn.addEventListener('click', () => {
        void resolveNativeApprovalCommand(appr, 'reject');
      });
      const approveBtn = node('button', 'decision-btn primary', busy ? '处理中…' : '批准执行');
      approveBtn.type = 'button';
      approveBtn.disabled = busy;
      approveBtn.addEventListener('click', () => {
        void resolveNativeApprovalCommand(appr, 'approve');
      });
      row.append(rejectBtn, approveBtn);
      actionBar.append(row);
    } else {
      actionBar.append(node('div', 'readonly-note', '🔒 局域网只读模式：当前仅可查看审批内容，请在本机 127.0.0.1:8787 或飞书任务群处理。'));
    }
    card.append(actionBar);
    detailScroll.append(card);
  }

  // Dedicated read-only artifact preview sheet overlay inside Focus detail column.
  // Reuse the existing sheet node across Focus re-renders so an open preview (or in-flight fetch) survives background refreshes.
  let focusSheet = $('focus-artifact-sheet');
  if (focusSheet) {
    setClass(focusSheet, 'is-overlay', true);
  } else {
    focusSheet = node('div', 'artifact-sheet is-overlay');
    focusSheet.id = 'focus-artifact-sheet';
    focusSheet.hidden = true;
    focusSheet.setAttribute('role', 'dialog');
    focusSheet.setAttribute('aria-label', '只读产物预览');
    const fHead = node('header', 'artifact-sheet-head');
    const fTitleWrap = node('div', 'artifact-sheet-title-wrap');
    fTitleWrap.append(node('span', 'artifact-sheet-kicker', '只读产物预览'));
    const fTitle = node('strong', 'artifact-sheet-title mono');
    fTitle.id = 'focus-artifact-title';
    fTitleWrap.append(fTitle);
    const fActions = node('div', 'artifact-sheet-actions');
    const fCopy = node('button', 'icon-btn', '复制路径');
    fCopy.type = 'button';
    fCopy.id = 'focus-artifact-copy-path';
    fCopy.addEventListener('click', () => {
      if (activeArtifactPath) copyText(activeArtifactPath, '已复制产物路径');
    });
    const fClose = node('button', 'icon-btn icon-btn-primary', '返回');
    fClose.type = 'button';
    fClose.id = 'focus-artifact-close';
    fClose.addEventListener('click', closeArtifactSheet);
    fActions.append(fCopy, fClose);
    fHead.append(fTitleWrap, fActions);
    const fPath = node('div', 'artifact-sheet-path mono');
    fPath.id = 'focus-artifact-path';
    const fBody = node('div', 'drawer-scroll artifact-sheet-body');
    fBody.id = 'focus-artifact-body';
    focusSheet.append(fHead, fPath, fBody);
  }

  detailCol.append(detailScroll, focusSheet);
  pane.replaceChildren(detailCol);
  reconcileWorkbenchShell();
}

function renderMemberSlot(target) {
  const slot = $('drawer-member-slot');
  if (!slot) return;
  if (target.kind === 'actor' && target.biz && (target.biz.workers || []).length > 1) {
    const tasksById = taskMap();
    const workers = target.biz.workers.map(row => tasksById.get(row.id) || row);
    const nextKey = JSON.stringify([
      'siblings',
      target.actor.id,
      target.biz.id,
      workers.map(worker => [worker.id, fallbackActorOperational(worker).status, displayShortTitle(worker)]),
    ]);
    if (nextKey === drawerMemberKey) return;
    drawerMemberKey = nextKey;

    const bar = node('div', 'member-switcher');
    bar.append(node('span', 'member-switcher-label', '同任务并发:'));
    const overviewBtn = node('button', 'member-chip', '业务概览');
    overviewBtn.type = 'button';
    overviewBtn.addEventListener('click', () => selectEntity('business', target.biz.id));
    bar.append(overviewBtn);

    for (const worker of workers) {
      const op = fallbackActorOperational(worker);
      const chip = node('button', 'member-chip' + (worker.id === target.actor.id ? ' active' : ''));
      chip.type = 'button';
      const label = worker.display?.roleLabel || displayShortTitle(worker);
      chip.append(
        node('span', 'dot ' + op.status + (op.status === 'running' ? ' pulse' : '')),
        node('span', '', label.length > 18 ? label.slice(0, 18) + '…' : label),
      );
      chip.addEventListener('click', () => selectEntity('actor', worker.id));
      bar.append(chip);
    }
    slot.replaceChildren(bar);
    return;
  }

  if (target.kind === 'actor' && target.actor.role === 'coordinator' && target.actor.projectId) {
    const activeBiz = businessTasksList().filter(b => b.projectId === target.actor.projectId && b.lifecycle.kind === 'active');
    if (activeBiz.length > 0) {
      const nextKey = JSON.stringify([
        'coordinator-biz',
        target.actor.id,
        activeBiz.map(biz => [biz.id, businessRollup(biz).status, displayFullTitle(biz)]),
      ]);
      if (nextKey === drawerMemberKey) return;
      drawerMemberKey = nextKey;

      const bar = node('div', 'member-switcher');
      bar.append(node('span', 'member-switcher-label', '负责活跃任务 (' + activeBiz.length + '):'));
      for (const biz of activeBiz) {
        const rollup = businessRollup(biz);
        const chip = node('button', 'member-chip');
        chip.type = 'button';
        const title = displayFullTitle(biz);
        chip.append(
          node('span', 'dot ' + rollup.status),
          node('span', '', title.length > 20 ? title.slice(0, 20) + '…' : title),
        );
        chip.addEventListener('click', () => selectEntity('business', biz.id));
        bar.append(chip);
      }
      slot.replaceChildren(bar);
      return;
    }
  }

  if (drawerMemberKey === 'empty') return;
  drawerMemberKey = 'empty';
  slot.replaceChildren();
}

/* ==================== Right Drawer Business Overview (Scheme A: Delivery Brief) ==================== */

function fallbackDeliverySummary(biz, rollup, sortedWorkers) {
  const isDelivered = biz.lifecycle?.kind === 'historical' && biz.lifecycle.outcome === 'delivered';
  const summaryText = (biz.lifecycle?.summary || '').trim();
  const goal = (summaryText && summaryText !== 'Registered by coordinator') ? summaryText : (rollup.note || displayShortTitle(biz));
  const issue = biz.source?.kind === 'issue'
    ? {
        repo: biz.source.repository,
        number: biz.source.number,
        url: biz.source.url,
        commentId: null,
        label: '#' + biz.source.number,
        state: 'OPEN',
        tags: [],
      }
    : null;
  return {
    goalOneLiner: goal,
    commits: [],
    codeStatusText: isDelivered ? '已正式交付' : '尚无代码推送记录',
    testSummary: {
      headline: isDelivered ? '已完成验证并交付' : (rollup.subLabel || '进行中'),
      detail: null,
      shortTag: null,
      tone: isDelivered ? 'ok' : 'neutral',
    },
    issue,
    issueSummary: issue ? '关联原始 Issue' : null,
    cleanup: {
      done: isDelivered,
      label: isDelivered ? '任务已正式收口归档' : '执行中或待收口',
    },
    nextStep: isDelivered
      ? '已交付归档，无待办动作'
      : sortedWorkers.length
        ? (rollup.note || '可进入关联 Worker 实时日志查看最新进展')
        : '等待项目协调者评估并派发执行 Worker',
    caveat: null,
  };
}

function buildStructuredBlocksElement(blocks, artifactIndex) {
  const list = node('div', 'structured-block-list');
  for (const blk of blocks) {
    const item = node('div', 'structured-block tone-' + (blk.tone || 'neutral'));
    if (blk.title) item.append(node('div', 'structured-block-title', blk.title));
    const md = node('div', 'md-body');
    md.append(renderSafeMarkdown(blk.markdown || '', { streaming: false, artifactIndex }));
    item.append(md);
    list.append(item);
  }
  return list;
}

function buildDeliveryGrid(biz, rollup, sortedWorkers, artifactIndex) {
  const delivery = biz.display?.delivery || fallbackDeliverySummary(biz, rollup, sortedWorkers);
  const section = node('section', 'delivery-section');

  const head = node('div', 'delivery-head');
  head.append(
    node('span', 'delivery-head-title', '核心交付摘要'),
    node('span', 'delivery-goal', delivery.goalOneLiner || displayShortTitle(biz)),
  );
  section.append(head);

  const grid = node('div', 'delivery-grid');

  // Slot 1: Branch & Commits
  const commitCard = node('div', 'metric-card' + (delivery.commits.length ? ' highlight' : ''));
  const commitLabel = node('div', 'metric-label');
  commitLabel.append(node('span', '', '分支与提交'));
  if (delivery.commits.length) {
    commitLabel.append(node('span', 'metric-state-tag ok', '已推送'));
  }
  commitCard.append(commitLabel);
  const commitVal = node('div', 'metric-value');
  if (delivery.commits.length) {
    for (const c of delivery.commits) {
      if (c.repo) commitVal.append(node('span', 'micro-pill', c.repo));
      commitVal.append(makeShaChip(c.sha, c.branch || ''));
    }
  } else {
    commitVal.append(node('span', 'meta-muted', delivery.codeStatusText));
  }
  commitCard.append(commitVal);
  grid.append(commitCard);

  // Slot 2: Tests & Verification
  const testTone = delivery.testSummary?.tone || 'neutral';
  const testCard = node('div', 'metric-card' + (testTone === 'warn' ? ' warn' : testTone === 'ok' ? ' highlight' : ''));
  const testLabel = node('div', 'metric-label');
  testLabel.append(node('span', '', '测试与实机验证'));
  if (testTone === 'warn') testLabel.append(node('span', 'metric-state-tag warn', '含边界披露'));
  else if (testTone === 'ok') testLabel.append(node('span', 'metric-state-tag ok', '已验证'));
  testCard.append(testLabel);
  testCard.append(node('div', 'metric-value tnum', delivery.testSummary?.headline || '尚无验证计数'));
  if (delivery.testSummary?.detail) {
    testCard.append(node('div', 'metric-sub', delivery.testSummary.detail));
  }
  grid.append(testCard);

  // Slot 3: Issue Status & Receipt
  const issueCard = node('div', 'metric-card');
  issueCard.append(node('div', 'metric-label', 'Issue 状态与回执'));
  const issueVal = node('div', 'metric-value');
  if (delivery.issue) {
    if (delivery.issue.state) {
      issueVal.append(node('span', 'micro-pill ' + (delivery.issue.state === 'OPEN' ? 'ok' : ''), delivery.issue.state));
    }
    for (const tag of delivery.issue.tags || []) {
      issueVal.append(node('span', 'micro-pill info', '+' + tag));
    }
    issueVal.append(makeExternalRefChip(delivery.issue.url, delivery.issue.label));
  } else {
    issueVal.append(node('span', 'meta-muted', '非 Issue 来源或暂无外链回执'));
  }
  issueCard.append(issueVal);
  if (delivery.issueSummary) {
    issueCard.append(node('div', 'metric-sub', delivery.issueSummary));
  }
  grid.append(issueCard);

  // Slot 4: Cleanup & Next Step
  const nextCard = node('div', 'metric-card' + (rollup.status === 'attention' ? ' warn' : rollup.status === 'failed' ? ' err' : ''));
  const nextLabel = node('div', 'metric-label');
  nextLabel.append(node('span', '', '环境清场与下一步'));
  if (delivery.cleanup?.done) {
    nextLabel.append(node('span', 'metric-state-tag ok', '✓ 已清场'));
  }
  nextCard.append(nextLabel);
  nextCard.append(node('div', 'metric-value', '→ ' + (delivery.nextStep || '等待推进')));
  if (delivery.cleanup?.label) {
    nextCard.append(node('div', 'metric-sub', delivery.cleanup.label));
  }
  grid.append(nextCard);

  section.append(grid);

  if (delivery.caveat) {
    section.append(node('div', 'caveat-banner', '⚠ 边界披露：' + delivery.caveat));
  }

  // Surface top-level artifacts if there are no workers to host them
  const topArtifacts = biz.display?.artifacts || [];
  if (sortedWorkers.length === 0 && topArtifacts.length > 0) {
    const artStrip = node('div', 'micro-pill-strip');
    for (const art of topArtifacts) {
      artStrip.append(makeArtifactChip(art.relativePath || art.rawPath, art.name, artifactIndex));
    }
    section.append(artStrip);
  }

  return section;
}

function buildWorkerArticleCard(worker, options) {
  const { singleWorker, sameAsParent, bizArtifacts, artifactIndex } = options;
  const op = fallbackActorOperational(worker);
  const wd = worker.display || null;
  const shortId = wd?.shortId || formatShortId(worker.id);
  const roleLabel = wd?.roleLabel || (op.status === 'completed' ? '执行代理 · 已收口' : '执行代理');

  const card = node('article', 'biz-worker-card');
  card.dataset.workerCard = worker.id;

  // Header: role + execution identity + decoupled "进入实时日志" primary CTA
  const head = node('div', 'biz-worker-head');
  const headLeft = node('div', 'biz-worker-head-left');
  if (singleWorker && sameAsParent) {
    // Visual de-duplication: parent header already displays the authoritative status badge
    const dot = node('span', 'dot ' + op.status + (op.status === 'running' ? ' pulse' : ''));
    dot.title = OP_STATUS[op.status]?.label || op.status;
    headLeft.append(dot);
  } else {
    headLeft.append(createStatusBadge(op.status, op.subLabel, false));
  }
  if (typeof cpBuildWorkerBadge === 'function' && typeof cpWorkerShortCode === 'function') {
    headLeft.append(cpBuildWorkerBadge(cpWorkerShortCode(worker, 0), false));
  }
  if (typeof cpBuildReadOnlyTag === 'function') {
    const roTag = cpBuildReadOnlyTag(worker);
    if (roTag) headLeft.append(roTag);
  }
  headLeft.append(node('span', 'biz-worker-role', roleLabel));
  const workerNodeInfo = resolveWorkerNodeInfo(worker);
  if (workerNodeInfo) {
    headLeft.append(buildNodeBadge(workerNodeInfo, 'node-badge-compact'));
  }
  if (worker.execution) {
    headLeft.append(node('span', 'identity-chip', executionIdentityText(worker.execution)));
  }

  const headActions = node('div', 'biz-worker-head-actions');
  const idBtn = node('button', 'copy-chip', shortId + ' ⧉');
  idBtn.type = 'button';
  idBtn.title = '复制 Worker 完整 ID：' + worker.id;
  idBtn.addEventListener('click', event => {
    stopProp(event);
    copyText(worker.id, '已复制 Worker ID：' + worker.id);
  });

  const liveBtn = node('button', 'worker-log-btn', '实时日志 →');
  liveBtn.type = 'button';
  liveBtn.dataset.selectActor = worker.id;
  liveBtn.title = '进入该 Worker 的实时日志流与诊断视图';
  liveBtn.addEventListener('click', event => {
    stopProp(event);
    selectEntity('actor', worker.id);
  });
  if (isLocalWritable && worker.formalCompletion === 'open') {
    const isPaused = worker.status === 'paused';
    const ctrlAction = isPaused ? 'resume' : 'pause';
    const ctrlKey = 'ctrl:' + worker.id;
    const ctrlBusy = inFlightCommands.has(ctrlKey);
    const ctrlBtn = node('button', 'copy-chip', ctrlBusy ? (isPaused ? '恢复中…' : '暂停中…') : (isPaused ? '恢复' : '暂停'));
    ctrlBtn.type = 'button';
    ctrlBtn.disabled = ctrlBusy;
    ctrlBtn.title = isPaused ? '恢复该 Worker 继续执行' : '立即中断并暂停该 Worker';
    ctrlBtn.addEventListener('click', event => {
      stopProp(event);
      void controlActorCommand(worker, ctrlAction);
    });
    headActions.append(ctrlBtn);
  }
  headActions.append(idBtn, liveBtn);
  head.append(headLeft, headActions);
  card.append(head);

  // Body: decoupled structured blocks with sanitized Markdown rendering
  const body = node('div', 'biz-worker-body');
  if (!singleWorker) {
    body.append(node('div', 'biz-worker-title', displayFullTitle(worker)));
  }

  const blocks = wd?.blocks?.length
    ? wd.blocks
    : [{ title: '最新进展', tone: op.status === 'failed' ? 'err' : op.status === 'attention' ? 'warn' : 'neutral', markdown: conciseActorSummary(worker) }];

  const isExpanded = Boolean(workerExpandState.get(worker.id));
  const hasOverflow = blocks.length > 3;
  const visibleBlocks = (hasOverflow && !isExpanded) ? blocks.slice(0, 3) : blocks;
  body.append(buildStructuredBlocksElement(visibleBlocks, artifactIndex));
  card.append(body);

  // Footer: artifact preview chips + expand toggle + copy full receipt
  const foot = node('div', 'biz-worker-foot');
  const footLeft = node('div', 'biz-worker-foot-left');

  const workerArtifacts = (wd?.artifacts?.length ? wd.artifacts : (singleWorker ? bizArtifacts : [])) || [];
  const hasArtOverflow = workerArtifacts.length > 8;
  const anyOverflow = hasOverflow || hasArtOverflow;

  if (anyOverflow) {
    const expandLabel = hasOverflow
      ? (isExpanded ? '收起分项 ↑' : '展开全部 ' + blocks.length + ' 项 ↓')
      : (isExpanded ? '收起产物 ↑' : '展开全部 ' + workerArtifacts.length + ' 个产物 ↓');
    const toggleBtn = node('button', 'worker-expand-btn', expandLabel);
    toggleBtn.type = 'button';
    toggleBtn.addEventListener('click', event => {
      stopProp(event);
      workerExpandState.set(worker.id, !isExpanded);
      businessOverviewKey = null;
      renderDrawer();
    });
    footLeft.append(toggleBtn);
  }

  const visibleArtifacts = (hasArtOverflow && !isExpanded) ? workerArtifacts.slice(0, 8) : workerArtifacts;
  for (const art of visibleArtifacts) {
    footLeft.append(makeArtifactChip(art.relativePath || art.rawPath, art.name, artifactIndex));
  }

  const receiptText = wd?.fullReceiptMarkdown || worker.completionSummary || conciseActorSummary(worker);
  const copyBtn = node('button', 'copy-chip', '复制回执');
  copyBtn.type = 'button';
  copyBtn.addEventListener('click', event => {
    stopProp(event);
    copyText(receiptText, '已复制 Worker 回执');
  });

  foot.append(footLeft, copyBtn);
  card.append(foot);
  return card;
}

function buildOverviewDisclosure(key, title, badgeText, hintText, bodyBuilder) {
  const details = node('details', 'overview-disclosure');
  details.dataset.disclosureKey = key;
  details.open = Boolean(disclosureState.get(key));

  const summary = node('summary', '');
  const left = node('span', 'disclosure-sum-left');
  left.append(node('span', 'disclosure-caret', '▸'), node('span', '', title));
  if (badgeText) left.append(node('span', 'micro-pill', badgeText));
  const hintEl = node('span', 'disclosure-sum-hint', details.open && hintText.includes('默认折叠') ? '点击收起' : hintText);
  summary.append(left, hintEl);
  details.append(summary);

  details.addEventListener('toggle', () => {
    disclosureState.set(key, details.open);
    if (hintText.includes('默认折叠')) {
      hintEl.textContent = details.open ? '点击收起' : hintText;
    }
  });

  const body = node('div', 'overview-disclosure-body');
  bodyBuilder(body);
  details.append(body);
  return details;
}

function renderBusinessOverview(target) {
  const container = $('business-overview');
  if (!container) return;
  const { biz, rollup } = target;
  const workers = biz.workers || [];
  const tasksById = taskMap();
  const sorted = workers.map(row => tasksById.get(row.id) || row)
    .sort((a, b) => fallbackActorOperational(b).rank - fallbackActorOperational(a).rank || (b.updatedAt || 0) - (a.updatedAt || 0));
  const projectLabel = (biz.project?.name || projectName(biz.projectId)) + (biz.project?.directory ? ' · ' + biz.project.directory : '');
  const expandSig = sorted.map(w => Boolean(workerExpandState.get(w.id)));

  const nextKey = JSON.stringify([
    biz.id,
    biz.version,
    biz.source,
    biz.lifecycle,
    biz.owner,
    biz.display,
    projectLabel,
    rollup,
    expandSig,
    sorted.map(worker => {
      const op = fallbackActorOperational(worker);
      return [worker.id, worker.shortCode || '', worker.title, op.status, op.subLabel, conciseActorSummary(worker), worker.threadNode, worker.execution, worker.display, worker.currentPlan, worker.toolSpans, worker.accessMode || '', worker.reassignedToShortCode || ''];
    }),
    typeof cpDensityMode === 'string' ? cpDensityMode : '',
    typeof cpCriticalPathOnly === 'boolean' ? cpCriticalPathOnly : false,
    typeof cpHistoryExpanded === 'boolean' ? cpHistoryExpanded : false,
    typeof cpSelectedWorkerId === 'string' ? cpSelectedWorkerId : '',
    snapshotStale,
  ]);
  if (nextKey === businessOverviewKey) return;
  businessOverviewKey = nextKey;

  const allArtifacts = [
    ...(biz.display?.artifacts || []),
    ...sorted.flatMap(w => w.display?.artifacts || []),
  ];
  const artifactIndex = buildArtifactIndex(allArtifacts);

  const stack = node('div', 'overview-stack');

  // 1. Top of Inverted Pyramid: Structured 2x2 Delivery Brief
  stack.append(buildDeliveryGrid(biz, rollup, sorted, artifactIndex));

  // 2. Associated Workers (or stage summary blocks when 0 workers)
  const workerSection = node('section', 'biz-worker-list');
  const singleWorker = sorted.length === 1;
  const singleDeduped = Boolean(biz.display?.singleWorkerDeduped) || (singleWorker && fallbackActorOperational(sorted[0]).status === rollup.status);

  const workerHead = node('div', 'biz-section-head');
  workerHead.append(
    node('span', '', singleWorker ? '执行代理与收口核验' : ('关联 Worker（' + sorted.length + '）')),
    node('span', 'biz-section-hint', singleWorker ? '卡内短链/产物可点 · 右侧按钮进实时日志' : '按紧急度排序 · 支持独立进入日志'),
  );
  workerSection.append(workerHead);

  if (!sorted.length) {
    if (biz.display?.blocks?.length) {
      workerSection.append(buildStructuredBlocksElement(biz.display.blocks, artifactIndex));
    }
    workerSection.append(node('div', 'empty-box empty-box-dashed', '该业务任务尚未委派 Worker，等待项目协调者决策或人工授权。'));
  } else {
    // When multiple workers exist and parent has an independent stage conclusion, show parent summary blocks first
    if (!singleWorker && biz.display?.blocks?.length && biz.lifecycle.summary !== 'Registered by coordinator') {
      workerSection.append(buildStructuredBlocksElement(biz.display.blocks, artifactIndex));
    }
    for (const worker of sorted) {
      workerSection.append(buildWorkerArticleCard(worker, {
        singleWorker,
        sameAsParent: singleDeduped,
        bizArtifacts: biz.display?.artifacts || [],
        artifactIndex,
      }));
    }
  }
  stack.append(workerSection);

  // 3. Bottom Progressive Disclosures (default collapsed)
  const disclosures = node('section', 'overview-disclosure-group');

  // 3a. Original Task Source (moved to bottom & collapsed by default)
  const sourceBadge = biz.display?.sourceKindLabel || businessSourceLabel(biz.source);
  disclosures.append(buildOverviewDisclosure(
    'biz-source:' + biz.id,
    '原始任务来源（完整保留）',
    sourceBadge,
    '默认折叠 · 点击展开',
    body => {
      const rawText = businessSourceText(biz.source);
      if (rawText) body.append(node('div', 'kv-source-body', rawText));
      if (biz.source?.kind === 'manual' && biz.source.attachments?.length) {
        const attachWrap = node('div', 'attachment-list');
        for (const att of biz.source.attachments) {
          attachWrap.append(node('span', 'ref-pill', (att.kind === 'image' ? '图片' : '文件') + ' · ' + (att.name || att.key)));
        }
        body.append(attachWrap);
      }
      const sourceUrl = biz.source?.kind === 'issue' ? safeHttpUrl(biz.source.url) : null;
      if (sourceUrl) {
        const linkWrap = node('div', 'kv-note');
        linkWrap.append(makeExternalRefChip(sourceUrl, '查看原始外部链接'));
        body.append(linkWrap);
      }
    },
  ));

  // 3b. Technical Identifiers, Internal Lifecycle Enum & Local Directory (demoted & collapsed by default)
  const rawLifecycleText = biz.lifecycle.kind === 'historical'
    ? ('historical (' + biz.lifecycle.outcome + ')')
    : 'active (活动业务任务)';
  disclosures.append(buildOverviewDisclosure(
    'biz-meta:' + biz.id,
    '技术标识与内部状态枚举',
    'v' + biz.version,
    rawLifecycleText,
    body => {
      const dl = node('dl', 'meta-dl');
      const addCopyRow = (label, value) => {
        dl.append(node('dt', '', label));
        const dd = node('dd', '');
        dd.append(node('span', '', value || '—'));
        if (value) {
          const copyBtn = node('button', 'copy-mini', '复制');
          copyBtn.type = 'button';
          copyBtn.addEventListener('click', () => copyText(value, '已复制 ' + label));
          dd.append(copyBtn);
        }
        dl.append(dd);
      };

      const ownerDd = node('dd', '');
      const ownerBtn = node('button', 'crumb-link', (biz.owner?.title || biz.owner?.taskId || '项目协调者') + ' ↗');
      ownerBtn.type = 'button';
      if (biz.owner?.taskId) ownerBtn.addEventListener('click', () => selectEntity('actor', biz.owner.taskId));
      ownerDd.append(ownerBtn);

      addCopyRow('业务任务 ID', biz.id);
      dl.append(
        node('dt', '', '内部周期枚举'), node('dd', '', rawLifecycleText + ' · version v' + biz.version),
        node('dt', '', '原始阶段记录'), node('dd', 'prose-dd', biz.lifecycle.summary || '—'),
        node('dt', '', '负责协调者'), ownerDd,
      );
      addCopyRow('所属项目目录', projectLabel);
      if (rollup.note && rollup.note !== biz.lifecycle.summary) {
        dl.append(node('dt', '', '聚合提示'), node('dd', 'prose-dd', rollup.note));
      }
      body.append(dl);
    },
  ));

  stack.append(disclosures);

  // Visually placed at top via CSS flex order: -1 while preserving childNodes[0..2] DOM contract
  if (typeof cpRenderBusinessWaterfall === 'function') {
    cpRenderBusinessWaterfall(target, stack);
  }
  container.replaceChildren(stack);
}

/* ==================== Actor Metadata, History & Diagnostics Views ==================== */

function renderMetadataView(actor) {
  const container = $('meta-view');
  if (!container) return;
  if (!actor) {
    if (metaViewKey === 'empty') return;
    metaViewKey = 'empty';
    container.replaceChildren(node('div', 'empty-box', '等待选择代理'));
    return;
  }

  const op = fallbackActorOperational(actor);
  const comp = actor.lifecycle?.kind === 'completed' ? actor.lifecycle.outcome : (actor.formalCompletion || 'open');
  const biz = businessForWorker(actor.id);
  const nextKey = JSON.stringify([
    actor.id,
    actor.role,
    actor.status,
    actor.executionStatus,
    comp,
    op.status,
    op.subLabel,
    actor.execution,
    actor.accessMode || null,
    actor.dispatchContext || null,
    actor.threadBackend,
    actor.threadNode,
    actor.projectId ? projectName(actor.projectId) : '',
    biz ? [biz.id, biz.version] : null,
    actor.threadId,
    actor.turnId,
    actor.currentTurn,
    actor.chatId,
    actor.repository,
    actor.recovery,
    actor.nextReminder,
    actor.updatedAt,
    actor.completionHistory,
    actor.lifecycle?.kind === 'completed' ? actor.lifecycle.deliveryReferences : null,
    snapshotStale,
  ]);
  if (nextKey === metaViewKey) return;
  metaViewKey = nextKey;

  const frag = document.createDocumentFragment();
  const artifactIndex = buildArtifactIndex(actor.display?.artifacts || []);

  const rawCard = node('div', 'kv-card');
  const rawTitle = node('div', 'kv-card-title');
  rawTitle.append(node('span', '', '底层原始运行态（渐进式披露）'), node('span', 'meta-code', OP_STATUS[op.status]?.label || op.status));
  rawCard.append(rawTitle);

  const grid = node('div', 'raw-state-grid');
  for (const [label, value] of [
    ['调度态 (status)', RAW_TASK_LABELS[actor.status] || actor.status || 'unknown'],
    ['执行回合态 (executionStatus)', RAW_EXEC_LABELS[actor.executionStatus] || actor.executionStatus || 'unknown'],
    ['正式结束态 (formalCompletion)', RAW_COMP_LABELS[comp] || comp],
  ]) {
    const box = node('div', 'raw-state-box');
    box.append(node('span', '', label), node('strong', '', value));
    grid.append(box);
  }
  rawCard.append(grid);
  rawCard.append(node('div', 'kv-note', '主视图将以上三套底层状态统一投影为「' + (OP_STATUS[op.status]?.label || op.status) + '」，降低排障扫描负担。'));
  frag.append(rawCard);

  const techCard = node('div', 'kv-card');
  const techTitle = node('div', 'kv-card-title');
  techTitle.append(node('span', '', '执行身份与技术标识符'));
  techCard.append(techTitle);

  const dl = node('dl', 'meta-dl');
  const addRow = (label, value, copyable = false, prose = false) => {
    dl.append(node('dt', '', label));
    const dd = node('dd', prose ? 'prose-dd' : '');
    if (copyable && value && value !== '尚未关联') {
      dd.append(node('span', '', value));
      const copyBtn = node('button', 'copy-mini', '复制');
      copyBtn.type = 'button';
      copyBtn.addEventListener('click', () => copyText(value, '已复制 ' + label));
      dd.append(copyBtn);
    } else {
      dd.textContent = value || '尚未关联';
    }
    dl.append(dd);
  };

  const nodeInfo = resolveWorkerNodeInfo(actor);
  const execText = actor.execution
    ? executionIdentityText(actor.execution)
    : (actor.threadBackend ? actor.threadBackend + (actor.threadNode && actor.threadNode !== 'local' ? '@' + actor.threadNode : '') : '尚未关联');
  const completionHistoryText = (actor.completionHistory || []).length
    ? actor.completionHistory.map(item => formatExactTime(item.at) + ' · [' + item.outcome + '] ' + item.summary).join('\n')
    : '尚无正式结束记录';

  addRow('角色', actor.role === 'coordinator' ? '项目协调者 (coordinator)' : actor.role === 'worker' ? '执行者 (worker)' : '未关联角色');
  if (actor.role === 'worker') {
    addRow('工作区权限', actor.accessMode === 'read-only' ? '只读沙箱 (read-only · 仅可读取与汇报)' : '可读写 (read-write)');
  }
  if (nodeInfo) addRow('运行节点', nodeInfo.summary);
  addRow('执行身份', execText);
  addRow('Actor ID', actor.id, true);
  addRow('所属项目', actor.projectId ? projectName(actor.projectId) : '未关联项目');
  addRow('归属业务任务', biz ? (biz.id + ' · v' + biz.version) : (actor.role === 'coordinator' ? '统筹项目全部业务任务' : '未关联业务任务'), Boolean(biz));
  addRow('Thread ID', actor.threadId || '尚未关联', Boolean(actor.threadId));
  addRow('Active Turn', actor.turnId || actor.currentTurn || '尚未关联');
  addRow('关联飞书群', actor.chatId || '无专属群（按需开启）', Boolean(actor.chatId));
  addRow('代码仓库', actor.repository || '尚未关联');
  addRow('恢复重试次数', String(actor.recovery?.attempts ?? 0));
  if (actor.nextReminder) {
    addRow('下次定时唤醒', formatExactTime(actor.nextReminder.dueAt) + ' · ' + actor.nextReminder.text, false, true);
  }
  addRow('最后记录更新', formatExactTime(actor.updatedAt));
  addRow('完成记录', completionHistoryText, false, true);
  techCard.append(dl);
  frag.append(techCard);

  if (actor.role === 'worker' && actor.dispatchContext) {
    const dc = actor.dispatchContext;
    const ctxCard = node('div', 'kv-card');
    const ctxTitle = node('div', 'kv-card-title');
    ctxTitle.append(
      node('span', '', '派发上下文清单（只读）'),
      node('span', 'meta-code', dc.accessMode === 'read-only' ? 'read-only' : 'read-write'),
    );
    ctxCard.append(ctxTitle);
    const ctxDl = node('dl', 'meta-dl');
    const addCtxRow = (label, value, prose = false) => {
      ctxDl.append(node('dt', '', label));
      const dd = node('dd', prose ? 'prose-dd' : '');
      dd.textContent = value;
      ctxDl.append(dd);
    };
    addCtxRow('装配时间', dc.assembledAt ? formatExactTime(dc.assembledAt) : '未知');
    addCtxRow('结构化交办单', dc.hasStructuredBrief ? '已启用 (brief)' : '纯文本派单 (prompt)');
    if (dc.issue) {
      const commentParts = ['附带 ' + dc.issue.commentsIncluded + ' 条评论'];
      if (dc.issue.commentsFilteredOut > 0) commentParts.push('过滤噪音 ' + dc.issue.commentsFilteredOut + ' 条');
      if (dc.issue.commentsOmitted > 0) commentParts.push('省略更早 ' + dc.issue.commentsOmitted + ' 条');
      if (dc.issue.bodyTruncated) commentParts.push('正文超长已保护截断');
      addCtxRow('一手 GitHub Issue', dc.issue.repository + '#' + dc.issue.number + '（' + commentParts.join(' · ') + '）', true);
    }
    if (dc.manualSourceIncluded || dc.forwardedImageCount > 0) {
      const userParts = [];
      if (dc.manualSourceIncluded) userParts.push('已直附用户原话');
      if (dc.forwardedImageCount > 0) userParts.push('自动转发原图 ' + dc.forwardedImageCount + ' 张');
      addCtxRow('用户原始素材', userParts.join(' · '));
    }
    if (Array.isArray(dc.overrideKeys) && dc.overrideKeys.length > 0) {
      addCtxRow('置顶用户覆盖口径', dc.overrideKeys.join('、'), true);
    }
    if (dc.predecessor) {
      const predParts = [dc.predecessor.taskId, '结局: ' + dc.predecessor.outcome];
      if (dc.predecessor.hasFailureDetails) predParts.push('含失败/报错线索');
      if (dc.predecessor.deliveryReferenceCount > 0) predParts.push('交付引用 ' + dc.predecessor.deliveryReferenceCount + ' 项');
      addCtxRow('前驱交接包', predParts.join(' · '), true);
    }
    if (Array.isArray(dc.artifactPaths) && dc.artifactPaths.length > 0) {
      addCtxRow('参考产物路径', dc.artifactPaths.join('\n'), true);
    }
    if (dc.workerPromptPath) {
      addCtxRow('项目 Worker 规范', dc.workerPromptPath, true);
    }
    if (dc.recordPolicy) {
      addCtxRow(
        '记录上下文配额',
        '上限 ' + dc.recordPolicy.workerRecordLimit + ' 条（置顶最多 ' + dc.recordPolicy.workerPinnedRecordLimit + ' 条 · 单条限 ' + dc.recordPolicy.recordTextLimit + ' 字）',
      );
    }
    ctxCard.append(ctxDl);
    frag.append(ctxCard);
  }

  if (actor.lifecycle?.kind === 'completed' && actor.lifecycle.deliveryReferences?.length) {
    const refCard = node('div', 'kv-card');
    refCard.append(node('div', 'kv-card-title', '交付引用记录'));
    const wrap = node('div', 'attachment-list');
    for (const ref of actor.lifecycle.deliveryReferences) {
      const commitRef = /^([\w.-]+)\s+([\w./-]+)\s+commit\s+([0-9a-f]{7,40})$/i.exec(ref.trim());
      if (commitRef) {
        wrap.append(makeShaChip(commitRef[3], commitRef[1] + ':' + commitRef[2]));
      } else if (/^https?:\/\//i.test(ref)) {
        wrap.append(makeExternalRefChip(ref));
      } else if (/[\\/]/.test(ref) || /^file:\/\//i.test(ref)) {
        wrap.append(makeArtifactChip(ref, null, artifactIndex));
      } else {
        wrap.append(node('span', 'ref-pill', ref));
      }
    }
    refCard.append(wrap);
    frag.append(refCard);
  }

  container.replaceChildren(frag);
}

function formatAttachmentBytes(bytes) {
  const n = Number(bytes || 0);
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return Math.round(n / 1024) + ' KB';
  return (n / (1024 * 1024)).toFixed(1) + ' MB';
}

function buildInputAttachmentsKey(attachments) {
  if (!Array.isArray(attachments) || !attachments.length) return '';
  return attachments.map(att => (att.kind || '') + ':' + (att.name || '') + ':' + (att.previewUrl || att.artifactPath || '')).join('|');
}

function renderInputAttachments(attachments) {
  if (!Array.isArray(attachments) || !attachments.length) return null;
  const wrap = node('div', 'attachment-list');
  for (const att of attachments) {
    const label = att.name || (att.kind === 'image' ? 'image' : 'file');
    const sizeText = formatAttachmentBytes(att.sizeBytes);
    if (att.kind === 'image' && att.previewUrl) {
      const btn = node('button', 'att-thumb-btn');
      btn.type = 'button';
      btn.title = '点击预览原图：' + label + (sizeText ? ' (' + sizeText + ')' : '');
      const img = document.createElement('img');
      img.className = 'att-thumb-img';
      img.loading = 'lazy';
      img.src = att.previewUrl;
      img.alt = label;
      const meta = node('span', 'att-thumb-meta', label + (sizeText ? ' · ' + sizeText : ''));
      btn.append(img, meta);
      btn.addEventListener('click', event => {
        stopProp(event);
        void openArtifactPreview(att.artifactPath || att.previewUrl, label);
      });
      wrap.append(btn);
      continue;
    }
    if (att.kind === 'image') {
      wrap.append(node('span', 'ref-pill', '🖼 ' + label + (att.downloaded ? '' : ' · 待下载')));
      continue;
    }
    if (att.artifactPath && READABLE_ARTIFACT_EXT_RE.test(att.artifactPath)) {
      const btn = node('button', 'ref-pill is-clickable', '📎 ' + label + (sizeText ? ' · ' + sizeText : ''));
      btn.type = 'button';
      btn.title = '只读预览附件：' + att.artifactPath;
      btn.addEventListener('click', event => {
        stopProp(event);
        void openArtifactPreview(att.artifactPath, label);
      });
      wrap.append(btn);
      continue;
    }
    wrap.append(node('span', 'ref-pill', '📎 ' + label + (sizeText ? ' · ' + sizeText : '')));
  }
  return wrap;
}

function renderHistory() {
  const target = $('history');
  if (!target) return;
  if (!detail) {
    target.replaceChildren(node('div', 'empty-box', '正在读取消息记录…'));
    return;
  }
  const artifactIndex = buildArtifactIndex(currentTask()?.display?.artifacts || []);
  const frag = document.createDocumentFragment();
  for (const input of detail.inputs || []) {
    const item = node('article', 'msg-item');
    const head = node('div', 'msg-head');
    head.append(
      node('strong', '', '输入 · ' + (input.origin || 'user') + (input.status ? ' (' + input.status + ')' : '')),
      node('time', 'mono tnum', formatExactTime(input.createdAt)),
    );
    item.append(head);
    const isUserOrigin = (input.origin || 'user') === 'user';
    if (!isUserOrigin && typeof renderFormattedSystemInput === 'function') {
      item.append(renderFormattedSystemInput(input.text || '', artifactIndex, '', 'hist:' + (input.id || '')));
    } else {
      item.append(node('div', 'msg-body', input.text || ''));
    }
    const attWrap = renderInputAttachments(input.attachments);
    if (attWrap) item.append(attWrap);
    frag.append(item);
  }
  for (const output of detail.outputs || []) {
    // Matches USER_MIRROR_OUTBOX_PREFIX in src/storage/outbox-repo.ts.
    const isMirror = typeof output.id === 'string' && output.id.startsWith('mirror:');
    const item = node('article', 'msg-item' + (isMirror ? '' : ' out'));
    const head = node('div', 'msg-head');
    head.append(node('strong', '', (isMirror ? '飞书同步' : '输出') + (output.status ? ' (' + output.status + ')' : '')));
    if (isMirror) {
      item.append(head, node('div', 'msg-body', output.text || ''));
    } else {
      const body = node('div', 'msg-body md-body');
      body.append(renderSafeMarkdown(output.text || '', { streaming: false, artifactIndex }));
      item.append(head, body);
    }
    frag.append(item);
  }
  if (!frag.childNodes.length) {
    frag.append(node('div', 'empty-box', '该代理暂无消息记录'));
  }
  target.replaceChildren(frag);
}

function renderDiagnostics() {
  const target = $('diagnostics');
  if (!target) return;
  const rows = detail?.diagnostics || [];
  if (!rows.length) {
    target.replaceChildren(node('div', 'empty-box', '当前无系统对账或运行诊断异常'));
    return;
  }
  const frag = document.createDocumentFragment();
  for (const row of rows) {
    const el = node('div', 'diag-item');
    el.append(node('time', '', formatExactTime(row.created_at) + ' · ' + row.scope), node('span', '', row.message));
    frag.append(el);
  }
  target.replaceChildren(frag);
}

/* ==================== Live Stream Timeline (Incremental Patch & Scroll Anchor Stability) ==================== */

function normalizeEntry(entry) {
  const type = entry.type
    || (entry.kind === 'agent_message' ? (entry.label === '最终回答' ? 'OUTPUT' : 'NARRATIVE')
      : entry.kind === 'agent_delta' || entry.kind === 'agent_start' ? 'NARRATIVE'
      : entry.kind === 'tool_start' || entry.kind === 'tool_end' ? 'TOOL_CALL'
      : entry.kind === 'error' ? ((entry.label || '').includes('重试') ? 'RETRY' : 'BLOCKER')
      : 'PHASE');
  return { ...entry, type };
}

function entryMatchesStreamFilter(entry) {
  if (streamFilter === 'all') return true;
  if (streamFilter === 'narrative') return entry.type === 'INPUT' || entry.type === 'NARRATIVE' || entry.type === 'OUTPUT' || entry.type === 'EVIDENCE';
  if (streamFilter === 'tools') return entry.type === 'TOOL_CALL';
  if (streamFilter === 'alerts') return entry.type === 'WAITING' || entry.type === 'BLOCKER' || entry.type === 'RETRY' || entry.type === 'PHASE';
  return true;
}

function formatPhaseLabel(rawText) {
  const val = String(rawText || '').trim();
  if (!val) return '';
  if (val === 'inProgress' || val === 'in_progress') return '本轮执行中';
  if (val === 'completed') return '本轮执行已完成';
  if (val === 'interrupted') return '本轮执行已中断';
  if (val === 'failed') return '本轮执行异常结束';
  return val;
}

function updateJumpLatestButton() {
  const btn = $('jump-latest-btn');
  const countEl = $('jump-latest-count');
  const pill = $('follow-pill');
  const quietStatus = $('live-quiet-status');
  const isLiveVisible = Boolean(selectedEntity && drawerTab === 'live' && selectedId);

  if (btn) {
    const nextHidden = !isLiveVisible || followingBottom;
    if (btn.hidden !== nextHidden) btn.hidden = nextHidden;
  }
  if (countEl) {
    const nextHidden = !isLiveVisible || followingBottom || unreadLiveCount <= 0;
    if (countEl.hidden !== nextHidden) countEl.hidden = nextHidden;
    if (unreadLiveCount > 0) {
      const nextCount = unreadLiveCount + ' 条新输出';
      if (countEl.textContent !== nextCount) countEl.textContent = nextCount;
    }
  }
  if (pill) {
    const nextClass = 'follow-indicator ' + (followingBottom ? 'following' : 'paused');
    const nextText = followingBottom ? '● 粘底追踪中' : '❚❚ 已暂停跟底';
    if (pill.className !== nextClass) pill.className = nextClass;
    if (pill.textContent !== nextText) pill.textContent = nextText;
  }
  if (quietStatus) {
    const nextQuietClass = 'live-quiet-status ' + (followingBottom ? 'following' : 'paused');
    const nextQuietText = followingBottom ? '● 实时同步中' : '❚❚ 已暂停跟底';
    if (quietStatus.className !== nextQuietClass) quietStatus.className = nextQuietClass;
    if (quietStatus.textContent !== nextQuietText) quietStatus.textContent = nextQuietText;
  }
}

function scrollOutputToBottom(smooth) {
  const target = $('output');
  if (!target) return;
  programmaticScroll = true;
  if (typeof target.scrollTo === 'function') {
    target.scrollTo({ top: target.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
  } else {
    target.scrollTop = target.scrollHeight;
  }
  followingBottom = true;
  unreadLiveCount = 0;
  updateJumpLatestButton();
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => { programmaticScroll = false; });
  } else {
    programmaticScroll = false;
  }
}

function buildToolGroupNode(block, defaultOpen) {
  const details = node('details', 'tool-group');
  details.dataset.groupKey = block.groupKey;
  details.open = disclosureState.has(block.groupKey) ? disclosureState.get(block.groupKey) : defaultOpen;
  details.addEventListener('toggle', () => {
    disclosureState.set(block.groupKey, details.open);
  });

  const sum = node('summary', '');
  const left = node('span', 'tool-sum-left');
  const caret = node('span', 'tool-caret', '▸');
  const label = node('span', 'tool-sum-label', '');
  const names = node('span', 'tool-sum-names', '');
  left.append(caret, label, names);
  sum.append(left, node('span', 'tool-meta-tag', '仅元数据'));

  const list = node('div', 'tool-list');
  details.append(sum, list);

  return { kind: 'tool_group', el: details, labelEl: label, namesEl: names, listEl: list, count: -1 };
}

function patchToolGroupNode(record, block) {
  if (record.count === block.items.length) return;
  const labelCounts = new Map();
  for (const item of block.items) {
    const toolLabel = item.label || '工具调用';
    labelCounts.set(toolLabel, (labelCounts.get(toolLabel) || 0) + 1);
  }
  const summaryNames = [...labelCounts.entries()].map(([name, count]) => count > 1 ? name + ' ×' + count : name).join(', ');
  record.labelEl.textContent = '已折叠 ' + block.items.length + ' 次工具调用';
  record.namesEl.textContent = '· ' + summaryNames;

  const startIdx = record.count > 0 && record.count < block.items.length ? record.count : 0;
  if (startIdx === 0) record.listEl.replaceChildren();
  const frag = document.createDocumentFragment();
  for (let i = startIdx; i < block.items.length; i++) {
    const item = block.items[i];
    const row = node('div', 'tool-row');
    row.append(
      node('span', 'tool-badge', item.label || 'TOOL'),
      node('span', 'tool-desc', item.text || ''),
      node('span', 'tool-time tnum', formatClock(item.createdAt)),
    );
    frag.append(row);
  }
  record.listEl.append(frag);
  record.count = block.items.length;
}

function resolveEntryPresentation(ev) {
  if (ev.type === 'INPUT') {
    const isSystem = (ev.label || '任务输入') !== '用户输入';
    return {
      className: 'log-input' + (isSystem ? ' is-system' : ' is-user'),
      tagText: '↳ ' + (ev.label || '任务输入'),
    };
  }
  if (ev.type === 'NARRATIVE') {
    return { className: 'log-narrative', tagText: '✦ ' + (ev.label || 'AI 可见叙述') };
  }
  if (ev.type === 'OUTPUT' || ev.type === 'EVIDENCE') {
    if (typeof ev.id === 'string' && ev.id.startsWith('group-out:')) {
      const isUncertain = ev.label === '飞书群状态待确认';
      const isPending = ev.label === '飞书群发送中';
      return {
        className: 'log-output is-feishu-group' + (isUncertain ? ' is-uncertain' : isPending ? ' is-pending' : ''),
        tagText: isUncertain ? '⚠ 飞书群状态待确认' : isPending ? '⏳ 飞书群发送中' : '↗ 已发飞书群',
      };
    }
    const activeRole = detail?.task?.role || currentTask()?.role || null;
    const displayLabel = ev.type === 'OUTPUT' && ev.label === '最终回答' && activeRole === 'coordinator'
      ? '内部总结'
      : (ev.label || (ev.type === 'EVIDENCE' ? '验证证据' : '最终产出'));
    return { className: 'log-output', tagText: '✓ ' + displayLabel };
  }
  if (ev.type === 'WAITING' || ev.type === 'BLOCKER' || ev.type === 'RETRY') {
    const isWaiting = ev.type === 'WAITING';
    return {
      className: 'log-alert ' + (isWaiting ? 'waiting' : 'blocker'),
      tagText: (isWaiting ? '⏳ ' : '⚠ ') + (ev.label || ev.type),
    };
  }
  return { className: 'log-phase', tagText: ev.label || ev.type };
}

function buildEntryNode(ev) {
  const { className, tagText } = resolveEntryPresentation(ev);
  const useMarkdown = ev.type === 'NARRATIVE' || ev.type === 'OUTPUT' || ev.type === 'EVIDENCE';
  const bodyClass = useMarkdown ? 'narrative-body md-body' : 'log-text';
  const card = node('article', className);

  card.dataset.type = ev.type;
  card.dataset.entryId = ev.id;
  const meta = node('div', 'log-meta-head');
  const activeActorForLog = selectedId ? taskMap().get(selectedId) : null;
  if (activeActorForLog && activeActorForLog.shortCode && typeof cpBuildWorkerBadge === 'function') {
    meta.append(cpBuildWorkerBadge(activeActorForLog.shortCode, true));
  }
  const tagEl = node('span', 'log-kind-tag', tagText);
  const timeEl = node('time', 'mono tnum', formatClock(ev.createdAt));
  meta.append(tagEl, timeEl);
  const bodyEl = node('div', bodyClass);
  card.append(meta, bodyEl);
  if (ev.type === 'NARRATIVE' || ev.type === 'OUTPUT' || ev.type === 'EVIDENCE') {
    const actions = node('div', 'turn-actions');
    const forkBtn = node('button', 'turn-act-btn', '⑂ 从此处开旁支');
    forkBtn.type = 'button';
    forkBtn.dataset.forkEntry = ev.id || '';
    forkBtn.addEventListener('click', () => {
      if (typeof openSideFromEntry === 'function') openSideFromEntry(ev.label || '回复片段', bodyEl.textContent || '');
    });
    actions.append(forkBtn);
    card.append(actions);
  }

  return {
    kind: 'entry',
    el: card,
    tagEl,
    timeEl,
    bodyEl,
    attEl: null,
    useMarkdown,
    lastText: null,
    lastAttKey: '',
    lastStreaming: null,
    lastClassName: className,
    lastTagText: tagText,
  };
}

function patchEntryNode(record, ev, isStreaming, artifactIndex) {
  const { className, tagText } = resolveEntryPresentation(ev);
  if (record.lastClassName !== className) {
    record.el.className = className;
    record.lastClassName = className;
  }
  if (record.lastTagText !== tagText) {
    record.tagEl.textContent = tagText;
    record.lastTagText = tagText;
  }
  const nextText = ev.text || '';
  const hasAttachments = ev.type === 'INPUT' && Array.isArray(ev.attachments) && ev.attachments.length > 0;
  const nextAttKey = ev.type === 'INPUT' ? buildInputAttachmentsKey(ev.attachments) : '';
  const textChanged = record.lastText !== nextText || record.lastStreaming !== isStreaming;
  const attChanged = record.lastAttKey !== nextAttKey;
  if (!textChanged && !attChanged) return;
  record.lastText = nextText;
  record.lastStreaming = isStreaming;
  record.lastAttKey = nextAttKey;
  record.timeEl.textContent = formatClock(ev.createdAt);

  if (textChanged || attChanged) {
    if (ev.type === 'INPUT' && (ev.label || '任务输入') !== '用户输入' && typeof renderFormattedSystemInput === 'function') {
      record.bodyEl.hidden = !nextText.trim() && hasAttachments;
      if (textChanged) {
        record.bodyEl.replaceChildren(renderFormattedSystemInput(nextText, artifactIndex, formatClock(ev.createdAt), 'sys:' + (ev.id || '')));
      }
    } else if (record.useMarkdown) {
      if (textChanged) {
        record.bodyEl.replaceChildren(renderSafeMarkdown(nextText, { streaming: isStreaming, artifactIndex }));
      }
    } else if (ev.type === 'PHASE') {
      record.el.dataset.rawPhase = nextText;
      const friendly = formatPhaseLabel(nextText);
      record.bodyEl.hidden = !friendly;
      if (textChanged) record.bodyEl.textContent = friendly;
    } else {
      record.bodyEl.hidden = ev.type === 'INPUT' && !nextText.trim() && hasAttachments;
      if (textChanged) record.bodyEl.textContent = nextText;
    }
  }
  if (attChanged) {
    if (record.attEl) {
      record.attEl.remove();
      record.attEl = null;
    }
    const attWrap = hasAttachments ? renderInputAttachments(ev.attachments) : null;
    if (attWrap) {
      record.el.append(attWrap);
      record.attEl = attWrap;
    }
  }
}

function renderTimeline(force = false) {
  const target = $('output');
  if (!target) return;

  const visible = entries.filter(entryMatchesStreamFilter);
  const countLabel = $('event-count');
  const nextCountText = visible.length + ' 条事件';
  if (countLabel && countLabel.textContent !== nextCountText) {
    countLabel.textContent = nextCountText;
  }

  const last = visible[visible.length - 1];
  const nextKey = [selectedId || '', streamFilter, entriesRevision, visible.length, last?.id || '', last?.text?.length || 0, last?.seq ?? ''].join('|');
  if (!force && nextKey === timelineRenderKey) {
    updateJumpLatestButton();
    return;
  }
  timelineRenderKey = nextKey;

  if (!visible.length) {
    resetTimelineCache();
    target.replaceChildren(node('div', 'empty-box', entries.length ? '当前过滤条件下没有匹配的事件' : '尚无可见执行事件，等待底层代理输出…'));
    updateJumpLatestButton();
    return;
  }

  const prevScrollTop = target.scrollTop || 0;
  const scope = (selectedId || '') + '::' + streamFilter;
  const canReuseIncremental = timelineCacheScope === scope && timelineTurnNodes.size > 0;
  if (!canReuseIncremental) {
    resetTimelineCache();
    timelineCacheScope = scope;
  }

  const turns = [];
  const turnOrdinals = new Map();
  let nextTurnOrdinal = 1;
  for (const entry of visible) {
    const rawGroupKey = entry.phase ? 'phase:' + entry.phase : (entry.turnId ? 'turn:' + entry.turnId : 'default');
    let group = turns[turns.length - 1];
    if (!group || group.key !== rawGroupKey) {
      let displayTitle;
      let debugId = '';
      if (entry.phase) {
        displayTitle = formatPhaseLabel(entry.phase);
        if (entry.turnId) debugId = entry.turnId.slice(0, 8);
      } else if (entry.turnId) {
        if (!turnOrdinals.has(entry.turnId)) turnOrdinals.set(entry.turnId, nextTurnOrdinal++);
        displayTitle = '第 ' + turnOrdinals.get(entry.turnId) + ' 轮执行';
        debugId = entry.turnId.slice(0, 8);
      } else {
        displayTitle = '执行记录';
      }
      const turnIdKey = rawGroupKey + '#' + turns.length;
      group = { key: rawGroupKey, displayTitle, debugId, turnIdKey, startedAt: entry.createdAt, blocks: [] };
      turns.push(group);
    }
    if (entry.type === 'TOOL_CALL') {
      const lastBlock = group.blocks[group.blocks.length - 1];
      if (lastBlock && lastBlock.kind === 'tool_group') {
        lastBlock.items.push(entry);
      } else {
        group.blocks.push({ kind: 'tool_group', groupKey: rawGroupKey + '::tools::' + entry.id, items: [entry] });
      }
    } else {
      group.blocks.push({ kind: 'entry', blockKey: 'entry::' + entry.id, entry });
    }
  }

  const activeTurnKeys = new Set();
  const activeBlockKeys = new Set();
  const activeGroupKeys = new Set();
  const actor = currentTask();
  const detailTask = detail?.task || null;
  const actorRunning = Boolean(
    (actor && (actor.status === 'running' || actor.executionStatus === 'running'))
    || (detailTask && (detailTask.status === 'running' || detailTask.executionStatus === 'running')),
  );
  const artifactIndex = buildArtifactIndex(actor?.display?.artifacts || []);
  const defaultToolOpen = streamFilter === 'tools';

  let needsRootSync = !canReuseIncremental || target.childNodes.length !== turns.length;
  const orderedTurnEls = [];

  for (let tIdx = 0; tIdx < turns.length; tIdx++) {
    const turn = turns[tIdx];
    activeTurnKeys.add(turn.turnIdKey);
    let turnRec = timelineTurnNodes.get(turn.turnIdKey);
    if (!turnRec) {
      const section = node('section', 'turn-block');
      const head = node('div', 'turn-header');
      const pill = node('span', 'turn-pill');
      pill.append(node('span', 'turn-title', turn.displayTitle));
      let debugIdEl = null;
      if (turn.debugId) {
        debugIdEl = node('span', 'turn-debug-id', 'TURN ' + turn.debugId);
        debugIdEl.hidden = !debugPanelOpen;
        pill.append(debugIdEl);
      }
      const timeEl = node('span', 'turn-time tnum', formatClock(turn.startedAt));
      head.append(pill, node('span', 'turn-line'), timeEl);
      const body = node('div', 'turn-body');
      section.append(head, body);
      turnRec = { el: section, bodyEl: body, debugIdEl, blockKeys: [] };
      timelineTurnNodes.set(turn.turnIdKey, turnRec);
      needsRootSync = true;
    } else if (turnRec.debugIdEl) {
      turnRec.debugIdEl.hidden = !debugPanelOpen;
    }
    orderedTurnEls.push(turnRec.el);

    const nextBlockKeys = [];
    const nextBlockEls = [];
    for (let bIdx = 0; bIdx < turn.blocks.length; bIdx++) {
      const block = turn.blocks[bIdx];
      if (block.kind === 'tool_group') {
        activeGroupKeys.add(block.groupKey);
        activeBlockKeys.add(block.groupKey);
        nextBlockKeys.push(block.groupKey);
        let rec = timelineBlockNodes.get(block.groupKey);
        if (!rec || rec.kind !== 'tool_group') {
          rec = buildToolGroupNode(block, defaultToolOpen);
          timelineBlockNodes.set(block.groupKey, rec);
        }
        patchToolGroupNode(rec, block);
        nextBlockEls.push(rec.el);
      } else {
        const ev = block.entry;
        activeBlockKeys.add(block.blockKey);
        nextBlockKeys.push(block.blockKey);
        let rec = timelineBlockNodes.get(block.blockKey);
        if (!rec || rec.kind !== 'entry' || rec.el.dataset.type !== ev.type) {
          rec = buildEntryNode(ev);
          timelineBlockNodes.set(block.blockKey, rec);
        }
        const isTailStreaming = ev.type === 'NARRATIVE' && (
          ev.kind === 'agent_delta'
          || ev.kind === 'agent_start'
          || (actorRunning && tIdx === turns.length - 1 && bIdx === turn.blocks.length - 1)
        );
        patchEntryNode(rec, ev, isTailStreaming, artifactIndex);
        nextBlockEls.push(rec.el);
      }
    }

    const sameBlockOrder = turnRec.blockKeys.length === nextBlockKeys.length
      && turnRec.blockKeys.every((k, idx) => k === nextBlockKeys[idx]);
    if (!sameBlockOrder) {
      // Fast-path pure append at tail without rebuilding existing sibling nodes
      const isPureAppend = turnRec.blockKeys.length > 0
        && nextBlockKeys.length > turnRec.blockKeys.length
        && turnRec.blockKeys.every((k, idx) => k === nextBlockKeys[idx]);
      if (isPureAppend) {
        for (let idx = turnRec.blockKeys.length; idx < nextBlockEls.length; idx++) {
          turnRec.bodyEl.append(nextBlockEls[idx]);
        }
      } else {
        turnRec.bodyEl.replaceChildren(...nextBlockEls);
      }
      turnRec.blockKeys = nextBlockKeys;
    }
  }

  for (const key of [...timelineTurnNodes.keys()]) {
    if (!activeTurnKeys.has(key)) timelineTurnNodes.delete(key);
  }
  for (const key of [...timelineBlockNodes.keys()]) {
    if (!activeBlockKeys.has(key)) timelineBlockNodes.delete(key);
  }
  for (const existingKey of [...disclosureState.keys()]) {
    if (existingKey.includes('::tools::') && !activeGroupKeys.has(existingKey)) {
      disclosureState.delete(existingKey);
    }
  }

  if (needsRootSync) {
    const existingChildren = Array.from(target.childNodes || []);
    const isPureRootAppend = canReuseIncremental
      && existingChildren.length > 0
      && orderedTurnEls.length > existingChildren.length
      && existingChildren.every((child, idx) => child === orderedTurnEls[idx]);
    if (isPureRootAppend) {
      for (let idx = existingChildren.length; idx < orderedTurnEls.length; idx++) {
        target.append(orderedTurnEls[idx]);
      }
    } else {
      target.replaceChildren(...orderedTurnEls);
    }
  }

  if (followingBottom) {
    scrollOutputToBottom(false);
  } else {
    target.scrollTop = prevScrollTop;
    updateJumpLatestButton();
  }
}

function renderStreamFilterBar() {
  const container = $('stream-filters');
  if (!container) return;
  const showLive = Boolean(selectedEntity && drawerTab === 'live');
  const nextKey = JSON.stringify([streamFilter, showLive]);
  if (nextKey === streamFilterKey) return;
  streamFilterKey = nextKey;

  const defs = [
    { key: 'all', label: '全部' },
    { key: 'narrative', label: '仅叙述与产出' },
    { key: 'tools', label: '展开工具' },
    { key: 'alerts', label: '异常/等待' },
  ];
  const frag = document.createDocumentFragment();
  for (const def of defs) {
    const btn = node('button', 'sf-btn' + (streamFilter === def.key ? ' active' : ''), def.label);
    btn.type = 'button';
    btn.dataset.streamFilter = def.key;
    btn.addEventListener('click', () => {
      streamFilter = def.key;
      renderStreamFilterBar();
      renderTimeline(true);
    });
    frag.append(btn);
  }
  container.replaceChildren(frag);
}

function renderDebugPanel(target) {
  const activeTarget = target === undefined ? resolveDrawerTarget() : target;
  const toggleBtn = $('drawer-debug-toggle-btn');
  const drawerMain = $('drawer-main');
  const panel = $('drawer-debug-panel');
  const streamToolbar = $('drawer-stream-toolbar');
  const quietStatus = $('live-quiet-status');
  const showLive = Boolean(activeTarget && drawerTab === 'live');
  const showPanel = Boolean(activeTarget && debugPanelOpen);

  if (toggleBtn) {
    setClass(toggleBtn, 'active', debugPanelOpen);
    if (typeof toggleBtn.setAttribute === 'function') {
      toggleBtn.setAttribute('aria-expanded', String(debugPanelOpen));
    }
  }
  if (drawerMain) setClass(drawerMain, 'show-debug', debugPanelOpen);
  if (quietStatus) quietStatus.hidden = !showLive;
  if (streamToolbar) streamToolbar.hidden = !showLive;
  if (panel) panel.hidden = !showPanel;

  for (const rec of timelineTurnNodes.values()) {
    if (rec && rec.debugIdEl) rec.debugIdEl.hidden = !debugPanelOpen;
  }

  const turnChip = $('debug-turn-chip');
  const stateChip = $('debug-state-chip');
  const routeChip = $('debug-route-chip');
  if (activeTarget) {
    const actor = activeTarget.kind === 'actor' ? activeTarget.actor : activeTarget.focusWorker;
    const lastTurn = [...entries].reverse().find(e => e.turnId)?.turnId || actor?.turnId || '';
    const lastPhase = [...entries].reverse().find(e => e.type === 'PHASE' && e.text)?.text || actor?.executionStatus || '未知';
    const routeText = actor?.execution ? executionIdentityText(actor.execution) : '默认';
    if (turnChip) turnChip.textContent = '回合：' + (lastTurn ? lastTurn.slice(0, 12) : '无');
    if (stateChip) stateChip.textContent = '执行态：' + lastPhase;
    if (routeChip) routeChip.textContent = '路由：' + routeText;
  }
}

function renderDrawerTabs(target) {
  const container = $('drawer-tabs');
  if (!container) return;

  let msgCount = 0;
  let diagCount = 0;
  let nextKey;
  let hasDecisionTab = false;
  let hasOpenDecision = false;
  if (target.kind === 'business') {
    hasOpenDecision = Boolean(target.biz.openDecision);
    hasDecisionTab = Boolean(
      hasOpenDecision
      || (target.biz.recentDecisions && target.biz.recentDecisions.length > 0)
      || cachedDecisionForBusiness(target.biz.id),
    );
    const validBizTabs = [
      ...(hasDecisionTab ? ['decision'] : []),
      'overview',
      ...(target.focusWorker ? ['live'] : []),
    ];
    if (!validBizTabs.includes(drawerTab)) {
      drawerTab = hasOpenDecision ? 'decision' : 'overview';
    }
    const focusOp = target.focusWorker ? fallbackActorOperational(target.focusWorker) : null;
    nextKey = JSON.stringify([
      'business',
      target.biz.id,
      drawerTab,
      (target.biz.workers || []).length,
      target.focusWorker?.id || '',
      focusOp?.status || '',
      hasDecisionTab,
      hasOpenDecision,
      target.biz.openDecision?.id || '',
      target.biz.openDecision?.version || 0,
      (target.biz.recentDecisions || []).length,
    ]);
  } else {
    drawerTab = ['live', 'history', 'diagnostics', 'meta'].includes(drawerTab) ? drawerTab : 'live';
    msgCount = (detail?.inputs?.length || 0) + (detail?.outputs?.length || 0);
    diagCount = detail?.diagnostics?.length || 0;
    nextKey = JSON.stringify(['actor', target.actor.id, drawerTab, msgCount, diagCount]);
  }

  if (nextKey === drawerTabsKey) {
    updateJumpLatestButton();
    return;
  }
  drawerTabsKey = nextKey;

  const tabList = node('div', 'tab-list');

  if (target.kind === 'business') {
    const valid = drawerTab;
    if (hasDecisionTab) {
      const decTab = node('button', 'd-tab' + (valid === 'decision' ? ' active' : ''));
      decTab.type = 'button';
      decTab.dataset.drawerTab = 'decision';
      decTab.append(node('span', '', '决策拍板'));
      if (hasOpenDecision) decTab.append(node('span', 'dot attention'));
      decTab.addEventListener('click', () => switchDrawerTab('decision', target));
      tabList.append(decTab);
    }

    const overviewTab = node('button', 'd-tab' + (valid === 'overview' ? ' active' : ''));
    overviewTab.type = 'button';
    overviewTab.dataset.drawerTab = 'overview';
    overviewTab.append(node('span', '', '业务概览与交付'), node('span', 'tab-badge tnum', (target.biz.workers || []).length));
    overviewTab.addEventListener('click', () => switchDrawerTab('overview', target));
    tabList.append(overviewTab);

    if (target.focusWorker) {
      const liveTab = node('button', 'd-tab' + (valid === 'live' ? ' active' : ''));
      liveTab.type = 'button';
      liveTab.dataset.drawerTab = 'live';
      const op = fallbackActorOperational(target.focusWorker);
      liveTab.append(node('span', '', '优先追踪日志'), node('span', 'dot ' + op.status));
      liveTab.addEventListener('click', () => switchDrawerTab('live', target));
      tabList.append(liveTab);
    }
  } else {
    const valid = drawerTab;
    const defs = [
      { key: 'live', label: '实时日志流', badge: 0, err: false },
      { key: 'history', label: '消息记录', badge: msgCount, err: false },
      { key: 'diagnostics', label: '诊断异常', badge: diagCount, err: diagCount > 0 },
      { key: 'meta', label: '底层运行态', badge: 0, err: false },
    ];
    for (const def of defs) {
      const btn = node('button', 'd-tab' + (valid === def.key ? ' active' : ''));
      btn.type = 'button';
      btn.dataset.drawerTab = def.key;
      btn.append(node('span', '', def.label));
      if (def.badge > 0) btn.append(node('span', 'tab-badge tnum' + (def.err ? ' err' : ''), def.badge));
      btn.addEventListener('click', () => switchDrawerTab(def.key, target));
      tabList.append(btn);
    }
  }

  container.replaceChildren(tabList);

  const showLive = drawerTab === 'live';
  const showDecision = target.kind === 'business' && drawerTab === 'decision';
  const showOverview = target.kind === 'business' && drawerTab === 'overview';
  const showHistory = target.kind === 'actor' && drawerTab === 'history';
  const showDiag = target.kind === 'actor' && drawerTab === 'diagnostics';
  const showMeta = target.kind === 'actor' && drawerTab === 'meta';

  renderDebugPanel(target);
  if ($('decision-view')) $('decision-view').hidden = !showDecision;
  if ($('business-overview')) $('business-overview').hidden = !showOverview;
  if ($('output')) $('output').hidden = !showLive;
  if ($('history')) $('history').hidden = !showHistory;
  if ($('diagnostics')) $('diagnostics').hidden = !showDiag;
  if ($('meta-view')) $('meta-view').hidden = !showMeta;
  updateJumpLatestButton();
}

function switchDrawerTab(nextTab, target) {
  const current = resolveDrawerTarget() || target;
  drawerTab = nextTab;
  closeArtifactSheet();
  if (current.kind === 'business') {
    if (nextTab === 'live' && current.focusWorker) {
      if (selectedId !== current.focusWorker.id) {
        void connectActor(current.focusWorker.id, false);
        return;
      }
    } else if (nextTab !== 'live' && selectedId) {
      disconnectActor();
    }
  }
  if (nextTab === 'live') {
    followingBottom = true;
    unreadLiveCount = 0;
  }
  renderDrawer();
}

function resolveDrawerTarget() {
  if (!selectedEntity) return null;
  if (selectedEntity.kind === 'business') {
    const biz = businessById(selectedEntity.id);
    if (!biz) return null;
    const rollup = businessRollup(biz);
    const focusWorker = resolveFocusWorker(biz);
    return { kind: 'business', biz, rollup, focusWorker };
  }
  const actor = currentTask();
  if (!actor) return null;
  const biz = businessForWorker(actor.id);
  return { kind: 'actor', actor, biz, operational: fallbackActorOperational(actor) };
}

function setDrawerTitle(titleEl, refKey, shortTitle) {
  if (!titleEl) return;
  const frag = document.createDocumentFragment();
  if (refKey) frag.append(node('span', 'title-ref-key', refKey));
  frag.append(textNode(shortTitle));
  titleEl.replaceChildren(frag);
}

function configureIdChip(idEl, fullId, shortId) {
  if (!idEl) return;
  idEl.hidden = false;
  idEl.textContent = shortId;
  idEl.title = '点击复制完整标识：' + fullId;
  idEl.dataset.fullId = fullId;
}

function renderDrawer() {
  const target = resolveDrawerTarget();
  if (!target) {
    closeArtifactSheet();
    resetDrawerRenderKeys();
    renderDebugPanel(null);
    if ($('jump-latest-btn')) $('jump-latest-btn').hidden = true;
    composerRenderKey = null;
    if (typeof cpSyncDrawerHeaderControls === 'function') cpSyncDrawerHeaderControls(null);
    reconcileWorkbenchShell();
    return;
  }

  reconcileWorkbenchShell();

  const crumbs = $('drawer-crumbs');
  const titleEl = $('task-title');
  const badgeEl = $('task-badge');
  const nodeBadgeEl = $('task-node-badge');
  const idEl = $('task-id');
  const identityEl = $('task-identity');
  const updatedEl = $('updated-at');
  const sourceLink = $('source-link');
  const workerMetaEl = $('worker-count-meta');

  if (target.kind === 'actor') {
    const { actor, biz, operational: op } = target;
    const isCoordinator = actor.role === 'coordinator';
    const projLabel = projectName(actor.projectId);
    const url = isCoordinator ? null : safeHttpUrl(actor.display?.issueRef?.url || actor.sourceUrl || (biz?.source?.kind === 'issue' ? biz.source.url : null));
    const refKey = isCoordinator ? null : (displayRefKey(actor) || displayRefKey(biz));
    const shortTitle = isCoordinator ? (projLabel + ' · 项目协调者') : displayShortTitle(actor);
    const shortId = actor.display?.shortId || formatShortId(actor.id);
    const actorNodeInfo = resolveWorkerNodeInfo(actor);
    const nextHeaderKey = JSON.stringify([
      'actor',
      actor.id,
      shortId,
      refKey || '',
      shortTitle,
      actor.role || '',
      actor.display?.roleLabel || '',
      projLabel,
      isCoordinator ? '' : (biz?.id || ''),
      isCoordinator ? '' : (biz ? displayFullTitle(biz) : ''),
      op.status,
      op.subLabel,
      actor.execution,
      actor.threadNode || null,
      url || '',
      snapshotStale,
    ]);
    if (nextHeaderKey !== drawerHeaderKey) {
      drawerHeaderKey = nextHeaderKey;
      if (crumbs) {
        const frag = document.createDocumentFragment();
        frag.append(node('span', 'project-chip', projLabel));
        frag.append(node('span', '', '/'));
        if (!isCoordinator && biz) {
          const backLabel = displayFullTitle(biz);
          const backBtn = node('button', 'crumb-link', backLabel);
          backBtn.type = 'button';
          backBtn.title = backLabel;
          backBtn.addEventListener('click', () => selectEntity('business', biz.id));
          frag.append(backBtn, node('span', '', '/'));
        }
        frag.append(node('span', '', isCoordinator ? '常驻项目协调者' : (actor.display?.roleLabel || (biz ? 'Worker' : '未关联旧记录'))));
        crumbs.replaceChildren(frag);
      }
      setDrawerTitle(titleEl, refKey, shortTitle);
      if (badgeEl) {
        const freshBadge = createStatusBadge(op.status, op.subLabel, false, true);
        badgeEl.className = freshBadge.className;
        badgeEl.replaceChildren(...Array.from(freshBadge.childNodes));
      }
      applyNodeBadgeElement(nodeBadgeEl, actorNodeInfo);
      configureIdChip(idEl, actor.id, shortId);
      if (identityEl) {
        if (actor.execution) {
          identityEl.hidden = false;
          identityEl.textContent = executionIdentityText(actor.execution);
        } else {
          identityEl.hidden = true;
        }
      }
      if (sourceLink) {
        sourceLink.hidden = !url;
        if (url) {
          sourceLink.href = url;
          sourceLink.textContent = shortenGitHubLink(url, '查看来源');
        } else if (typeof sourceLink.removeAttribute === 'function') {
          sourceLink.removeAttribute('href');
        }
      }
      if (workerMetaEl) workerMetaEl.hidden = true;
    }
    const nextUpdated = '更新于 ' + relativeTime(actor.updatedAt);
    if (updatedEl && updatedEl.textContent !== nextUpdated) updatedEl.textContent = nextUpdated;
  } else {
    const { biz, rollup } = target;
    const projLabel = biz.project?.name || projectName(biz.projectId);
    const url = safeHttpUrl(biz.display?.delivery?.issue?.url || (biz.source?.kind === 'issue' ? biz.source.url : null));
    const refKey = displayRefKey(biz);
    const shortTitle = displayShortTitle(biz);
    const shortId = biz.display?.shortId || formatShortId(biz.id);
    const moduleTag = biz.display?.moduleTag || null;
    const caseTags = biz.display?.caseTags || [];
    const workerCount = (biz.workers || []).length;
    const bizRemoteNodes = collectRemoteWorkerNodes(biz.workers, taskMap());
    const primaryRemoteNode = bizRemoteNodes[0] || null;
    const nextHeaderKey = JSON.stringify([
      'business',
      biz.id,
      shortId,
      refKey || '',
      shortTitle,
      moduleTag || '',
      caseTags,
      workerCount,
      biz.version,
      projLabel,
      rollup.status,
      rollup.subLabel,
      primaryRemoteNode ? [primaryRemoteNode.node, primaryRemoteNode.source] : null,
      url || '',
      snapshotStale,
    ]);
    if (nextHeaderKey !== drawerHeaderKey) {
      drawerHeaderKey = nextHeaderKey;
      if (crumbs) {
        const frag = document.createDocumentFragment();
        frag.append(node('span', 'project-chip', projLabel), node('span', '', '/'));
        if (moduleTag) {
          frag.append(node('span', 'micro-pill', moduleTag));
        } else {
          frag.append(node('span', '', '业务任务'));
        }
        for (const tag of caseTags.slice(0, 3)) {
          frag.append(node('span', 'micro-pill mono', tag));
        }
        crumbs.replaceChildren(frag);
      }
      setDrawerTitle(titleEl, refKey, shortTitle);
      if (badgeEl) {
        const freshBadge = createStatusBadge(rollup.status, rollup.subLabel, false, true);
        badgeEl.className = freshBadge.className;
        badgeEl.replaceChildren(...Array.from(freshBadge.childNodes));
      }
      applyNodeBadgeElement(nodeBadgeEl, primaryRemoteNode);
      configureIdChip(idEl, biz.id, shortId);
      if (identityEl) { identityEl.hidden = true; }
      if (sourceLink) {
        sourceLink.hidden = !url;
        if (url) {
          sourceLink.href = url;
          sourceLink.textContent = shortenGitHubLink(url, '查看来源');
        } else if (typeof sourceLink.removeAttribute === 'function') {
          sourceLink.removeAttribute('href');
        }
      }
      if (workerMetaEl) {
        workerMetaEl.hidden = false;
        workerMetaEl.textContent = '· ' + workerCount + ' 个关联 Worker';
      }
    }
    const nextUpdated = '更新于 ' + relativeTime(biz.updatedAt);
    if (updatedEl && updatedEl.textContent !== nextUpdated) updatedEl.textContent = nextUpdated;
  }

  renderTrustSlot(target);
  renderGuidanceSlot(target);
  renderTodoDock(target);
  renderDirectChatStrip(target);
  renderMemberSlot(target);
  renderDrawerTabs(target);
  renderStreamFilterBar();

  if (target.kind === 'business') {
    if (drawerTab === 'decision') renderDecisionView(target);
    else if (drawerTab === 'overview') renderBusinessOverview(target);
    else renderTimeline(false);
  } else {
    renderTimeline(false);
    if (detailRenderRef !== detail) {
      detailRenderRef = detail;
      renderHistory();
      renderDiagnostics();
    }
    renderMetadataView(target.actor);
  }
  if (typeof renderComposer === 'function') renderComposer(target);
  if (typeof syncSideThreadPaneForTarget === 'function') syncSideThreadPaneForTarget(target);
  else if (typeof updateSideBadges === 'function') updateSideBadges(target);
  if (typeof cpSyncDrawerHeaderControls === 'function') cpSyncDrawerHeaderControls(target);
  if (typeof cpRenderRightStepsPanel === 'function') cpRenderRightStepsPanel(target);
  if (typeof cpRenderStartupSnapshot === 'function') cpRenderStartupSnapshot(target);
  if (typeof syncWorkspacePanes === 'function') syncWorkspacePanes();
}

function disconnectActor() {
  ++selectionGeneration;
  if (stream) {
    stream.close();
    stream = null;
  }
  selectedId = null;
  detail = null;
  entries = [];
  ++entriesRevision;
  lastSeq = '';
  detailLoading = false;
  needsDetail = false;
  detailRetryDelay = 1000;
  followingBottom = true;
  unreadLiveCount = 0;
  resetDrawerRenderKeys();
  for (const key of [...disclosureState.keys()]) {
    if (key.includes('::tools::')) disclosureState.delete(key);
  }
  if ($('stream-status')) $('stream-status').textContent = '只读态势检视';
  if (!snapshotStale) showError('');
  renderConnection();
}

function closeDrawer() {
  closeArtifactSheet();
  disconnectActor();
  selectedEntity = null;
  renderOverview(true);
  renderDrawer();
}

function selectEntity(kind, id, options) {
  closeArtifactSheet();
  if (viewMode !== 'panorama') {
    setViewMode('panorama', { preserveSelection: true });
  }
  if (kind === 'actor') {
    void selectTask(id, false);
    return;
  }
  const changed = !selectedEntity || selectedEntity.kind !== 'business' || selectedEntity.id !== id;
  disconnectActor();
  selectedEntity = { kind: 'business', id };
  const biz = businessById(id);
  const hasOpenDecision = Boolean(biz?.openDecision);
  if (options?.tab) {
    drawerTab = options.tab;
  } else if (changed) {
    drawerTab = hasOpenDecision ? 'decision' : 'overview';
    streamFilter = 'all';
    followingBottom = true;
    unreadLiveCount = 0;
    const overviewEl = $('business-overview');
    if (overviewEl) overviewEl.scrollTop = 0;
    const decEl = $('decision-view');
    if (decEl) decEl.scrollTop = 0;
  }
  renderOverview(true);
  renderDrawer();
}

function retryDetail() {
  needsDetail = true;
  detailRetryAt = Date.now() + detailRetryDelay;
  detailRetryDelay = Math.min(detailRetryDelay * 2, 30000);
}

function mergeEvent(event) {
  if (event.taskId !== selectedId || event.threadId !== detail?.threadId) return;
  if (event.kind === 'plan_update') {
    const actor = currentTask();
    const parsed = parsePlanEventToView(event, actor);
    if (parsed) {
      livePlanOverrides.set(event.taskId, parsed);
      if (detail) detail.currentPlan = parsed;
      drawerTodoKey = null;
      renderTodoDock(resolveDrawerTarget());
    }
    if ($('last-event')) $('last-event').textContent = '计划更新 ' + formatClock(event.createdAt);
    return;
  }
  const id = 'event:' + event.key;
  const index = entries.findIndex(entry => entry.id === id);
  const next = normalizeEntry({ ...event, id });
  if (index < 0) {
    entries.push(next);
    if (!followingBottom && drawerTab === 'live') unreadLiveCount++;
  } else {
    entries[index] = next;
  }
  entries = entries.slice(-500);
  ++entriesRevision;
  renderTimeline(true);
  if ($('last-event')) $('last-event').textContent = '最后事件 ' + formatClock(event.createdAt);
}

async function loadDetail(id, generation) {
  const startedInvalidation = detailInvalidationVersion;
  const response = await fetch('/api/tasks/' + encodeURIComponent(id));
  if (generation !== selectionGeneration || selectedId !== id) return false;
  if (response.status === 404) {
    closeDrawer();
    return false;
  }
  if (!response.ok) throw new Error('读取 Worker 详情失败');
  const nextDetail = await response.json();
  if (generation !== selectionGeneration || selectedId !== id) return false;
  if (detail?.threadId !== nextDetail.threadId) {
    entries = [];
    resetTimelineCache();
  }
  detail = nextDetail;
  const timeline = (detail.timeline || detail.events || []).map(normalizeEntry);
  entries = (detail.history?.kind === 'unavailable'
    ? [...new Map([...entries, ...timeline].map(entry => [entry.id, entry])).values()]
    : timeline).slice(-500);
  ++entriesRevision;
  timelineRenderKey = null;
  lastSeq = detail.cursor || '';
  if (detail.history?.kind === 'unavailable') {
    retryDetail();
  } else if (detailInvalidationVersion === startedInvalidation) {
    needsDetail = false;
    detailRetryDelay = 1000;
  } else {
    needsDetail = true;
    detailRetryAt = 0;
    detailRetryDelay = 1000;
    scheduleControlRefresh();
  }
  if (!snapshotStale) {
    showError(detail.history?.kind === 'unavailable' ? (detail.history.reason || '执行历史暂不可用') + '；业务记录仍可查看' : '');
  }
  renderDrawer();
  return true;
}

async function connectActor(id, recovering = false) {
  const generation = ++selectionGeneration;
  if (stream) {
    stream.close();
    stream = null;
  }
  selectedId = id;
  detailLoading = true;

  if (!recovering) {
    detail = null;
    entries = [];
    ++entriesRevision;
    lastSeq = '';
    resetDrawerRenderKeys();
    for (const key of [...disclosureState.keys()]) {
      if (key.includes('::tools::')) disclosureState.delete(key);
    }
    needsDetail = false;
    detailRetryDelay = 1000;
    followingBottom = true;
    unreadLiveCount = 0;
  } else if (detail && detail.threadId !== currentTask()?.threadId) {
    detail = {
      ...detail,
      threadId: currentTask()?.threadId ?? null,
      history: { kind: 'unavailable', reason: 'Thread 已变更，正在重新读取执行历史' },
      timeline: [],
      events: [],
    };
    entries = [];
    ++entriesRevision;
    lastSeq = '';
    timelineRenderKey = null;
    resetTimelineCache();
    for (const key of [...disclosureState.keys()]) {
      if (key.includes('::tools::')) disclosureState.delete(key);
    }
    if ($('stream-status')) $('stream-status').textContent = '重连中 · 重新读取执行记录';
    showError('Thread 已变更，正在重新读取执行历史；业务记录仍可查看');
  }

  renderOverview(true);
  renderDrawer();
  renderConnection();
  if ($('last-event')) $('last-event').textContent = '仅展示可见叙述与工具摘要 · 不含隐藏推理';

  try {
    const ok = await loadDetail(id, generation);
    if (!ok || generation !== selectionGeneration || selectedId !== id) return;
  } catch (error) {
    if (generation !== selectionGeneration || selectedId !== id) return;
    showError(error.message);
    retryDetail();
    renderConnection();
    return;
  } finally {
    if (generation === selectionGeneration) detailLoading = false;
  }

  if (generation !== selectionGeneration || selectedId !== id) return;
  const nextStream = new EventSource(
    '/api/events?taskId=' + encodeURIComponent(id)
    + '&after=' + encodeURIComponent(lastSeq)
    + '&threadId=' + encodeURIComponent(detail.threadId || ''),
  );
  stream = nextStream;
  renderConnection();

  nextStream.onopen = () => {
    if (generation !== selectionGeneration || selectedId !== id || stream !== nextStream) return;
    renderConnection();
    if ($('stream-status')) $('stream-status').textContent = '实时同步中 · 接收执行事件';
  };
  nextStream.onerror = () => {
    if (generation !== selectionGeneration || selectedId !== id || stream !== nextStream) return;
    renderConnection();
    if ($('stream-status')) $('stream-status').textContent = '重连中 · 自动续接';
  };
  nextStream.addEventListener('reset', () => {
    if (generation !== selectionGeneration || selectedId !== id || stream !== nextStream) return;
    ++selectionGeneration;
    nextStream.close();
    stream = null;
    renderConnection();
    if ($('stream-status')) $('stream-status').textContent = '重连中 · 重新读取执行记录';
    if (!needsDetail) retryDetail();
  });
  nextStream.addEventListener('execution', message => {
    if (generation !== selectionGeneration || selectedId !== id || stream !== nextStream) return;
    try {
      mergeEvent(JSON.parse(message.data));
    } catch (error) {
      showError('事件读取失败：' + error.message);
    }
  });
}

async function selectTask(id, recovering = false) {
  if (viewMode !== 'panorama') {
    setViewMode('panorama', { preserveSelection: true });
  }
  const changed = !selectedEntity || selectedEntity.kind !== 'actor' || selectedEntity.id !== id;
  selectedEntity = { kind: 'actor', id };
  if (changed && !recovering) {
    drawerTab = 'live';
    streamFilter = 'all';
    for (const scrollId of ['history', 'diagnostics', 'meta-view']) {
      const pane = $(scrollId);
      if (pane) pane.scrollTop = 0;
    }
  }
  await connectActor(id, recovering);
}

async function resolvePendingDeepLink() {
  const decisionId = pendingDeepLinkDecisionId;
  if (!decisionId || !snapshot) return;

  let decision = findDecisionInSnapshot(decisionId);
  if (!decision) {
    try {
      const response = await fetch('/api/v1/decisions/' + encodeURIComponent(decisionId));
      if (response.ok) {
        const payload = await response.json().catch(() => ({}));
        if (payload?.decision) {
          decision = payload.decision;
          fetchedDecisionCache.set(decision.id, decision);
        }
      }
    } catch {}
  }

  if (pendingDeepLinkDecisionId !== decisionId) return;
  pendingDeepLinkDecisionId = null;

  if (!decision) {
    showToast('未找到对应的决策待办');
    return;
  }
  const biz = businessById(decision.businessTaskId);
  if (!biz) {
    showToast('对应的业务任务尚未加载或不存在');
    return;
  }
  if (viewMode !== 'panorama') setViewMode('panorama');
  selectEntity('business', biz.id, { tab: 'decision' });
}

function scheduleControlRefresh() {
  if (controlRefreshTimer && typeof window.clearTimeout === 'function') {
    window.clearTimeout(controlRefreshTimer);
    controlRefreshTimer = null;
  }
  if (typeof window.setTimeout === 'function') {
    controlRefreshTimer = window.setTimeout(() => {
      controlRefreshTimer = null;
      void refresh(true);
    }, 60);
  } else {
    void refresh(true);
  }
}

function startControlStream() {
  if (controlStream || typeof EventSource !== 'function') return;
  try {
    const nextControl = new EventSource('/api/events');
    controlStream = nextControl;
    let controlOpenedOnce = false;
    nextControl.addEventListener('open', () => {
      if (controlStream !== nextControl) return;
      if (controlOpenedOnce) {
        sideThreadsLoadedScopes.clear();
        const activeScope = typeof currentScopeKey === 'function' ? currentScopeKey() : '';
        if (activeScope && ((rightInspectorOpen && rightInspectorTab === 'side') || (typeof sideScopeHasRunning === 'function' && sideScopeHasRunning(activeScope)))) {
          if (typeof scheduleSideThreadRefresh === 'function') scheduleSideThreadRefresh(activeScope);
        }
      }
      controlOpenedOnce = true;
    });
    nextControl.addEventListener('control', message => {
      if (controlStream !== nextControl) return;
      try {
        const event = JSON.parse(message.data);
        if (event && (event.kind === 'decision_updated' || event.kind === 'trust_updated' || event.kind === 'policy_updated' || event.kind === 'message_queued' || event.kind === 'effort_updated')) {
          scheduleControlRefresh();
          if (event.kind === 'policy_updated') {
            if (intakeModalOpen && !isIntakeDirty()) {
              void loadIntakeRules(false);
            } else {
              intakeConfigLoaded = false;
            }
          }
          if ((event.kind === 'message_queued' || event.kind === 'effort_updated') && event.taskId && event.taskId === selectedId) {
            needsDetail = true;
            detailInvalidationVersion++;
            detailRetryAt = 0;
            detailRetryDelay = 1000;
          }
        } else if (event && event.kind === 'side_thread_updated') {
          if (typeof scheduleSideThreadRefresh === 'function') scheduleSideThreadRefresh(event.scopeKey || '');
        }
      } catch {}
    });
  } catch {}
}

async function refresh(force = false) {
  if (polling) {
    refreshQueued = true;
    return;
  }
  polling = true;
  try {
    const response = await fetch('/api/snapshot', snapshotEtag ? { headers: { 'If-None-Match': snapshotEtag } } : undefined);
    if (response.status === 304 && snapshot) {
      const rawNow = response.headers?.get?.('x-dashboard-now');
      if (rawNow !== null && rawNow !== undefined && rawNow !== '') {
        const headerNow = Number(rawNow);
        if (Number.isFinite(headerNow) && headerNow >= 0) snapshot.now = headerNow;
      }
      const headerRuntime = response.headers?.get?.('x-runtime-heartbeat');
      if (headerRuntime) {
        try { snapshot.runtime = JSON.parse(headerRuntime); } catch {}
      }
      snapshotStale = false;
      snapshotReceivedAt = Date.now();
      showError(detail?.history?.kind === 'unavailable' ? (detail.history.reason || '执行历史暂不可用') + '；业务记录仍可查看' : '');
      renderRuntime();
      if (selectedId && !detailLoading && needsDetail && Date.now() >= detailRetryAt) {
        await connectActor(selectedId, true);
      }
      renderConnection();
      return;
    }
    if (!response.ok) throw new Error('读取看板失败 · HTTP ' + response.status);
    snapshot = await response.json();
    snapshotEtag = response.headers?.get?.('etag') || null;
    snapshotStale = false;
    snapshotReceivedAt = Date.now();
    showError(detail?.history?.kind === 'unavailable' ? (detail.history.reason || '执行历史暂不可用') + '；业务记录仍可查看' : '');
    renderRuntime();
    renderOverview(force);
    syncIntakeTrigger();
    if (intakeModalOpen && intakeActiveTab === 'delivery') {
      renderDeliveryPolicyPreview();
    }

    if (pendingDeepLinkDecisionId) {
      void resolvePendingDeepLink();
    }

    if (selectedEntity?.kind === 'business' && !businessById(selectedEntity.id)) {
      closeDrawer();
    }
    if (selectedId && !allTasks().some(task => task.id === selectedId)) {
      if (selectedEntity?.kind === 'actor') {
        closeDrawer();
      } else {
        disconnectActor();
        renderDrawer();
      }
    }

    if (selectedId && detail && allTasks().find(task => task.id === selectedId)?.threadId !== detail.threadId) {
      await connectActor(selectedId, true);
    } else if (selectedId && !detailLoading && needsDetail && Date.now() >= detailRetryAt) {
      await connectActor(selectedId, true);
    } else if (selectedEntity) {
      renderDrawer();
    }
    renderConnection();
  } catch (error) {
    snapshotEtag = null;
    snapshotStale = true;
    renderConnection();
    showError(error.message + (snapshot ? '；以下显示最后已知状态' : '；尚无可用记录'));
    renderRuntime();
    renderOverview(force);
    if (selectedEntity) renderDrawer();
  } finally {
    polling = false;
    if (refreshQueued) {
      refreshQueued = false;
      void refresh(true);
    }
  }
}

/* ==================== Intake Rules Configurator ==================== */

const FILTER_REASON_LABELS = {
  state: '状态不符（如已关闭）',
  assignee: '经办人不匹配',
  type_not_enabled: '任务类型未启用',
  unclassified: '未分类（缺少原生类型或映射标签）',
  labels_all: '缺少必须包含的标签',
  labels_any: '未命中任一目标标签',
  labels_none: '命中排除标签',
  unmapped_native_type: '原生类型未配置映射',
  conflicting_type: '原生类型与标签类型冲突',
  unconfigured_repository: '仓库不在当前监听列表',
  pull_request: '拉取请求（自动跳过）',
};

const FILTER_REASON_STEPS = {
  unmapped_native_type: '①',
  conflicting_type: '①',
  unclassified: '①',
  type_not_enabled: '①',
  state: '②',
  assignee: '③',
  labels_all: '④',
  labels_any: '⑤',
  labels_none: '⑥',
  unconfigured_repository: '0',
  pull_request: '0',
};

const MAPPING_RELATED_REASONS = new Set(['unclassified', 'unmapped_native_type', 'conflicting_type']);
const TRUST_LEVEL_LABELS = {
  auto: '全自动',
  supervised: '人工监督',
  manual: '手动审批',
};

const VERIFICATION_MODE_LABELS = {
  batch: '批量合批验收',
  per_issue: '逐单即时验收',
  manual: '仅手动触发',
};

const VERIFICATION_TARGET_LABELS = {
  auto: '自动择优',
  remote_only: '仅远端',
  allow_local: '允许本机',
};

const PR_MODE_LABELS = {
  batch: '常驻批量 PR',
  hybrid_on_quota: '配额紧张混用',
  per_issue: '单单独立 PR',
};

const PR_OPEN_SCOPE_LABELS = {
  all: '全仓所有人',
  authors: '仅指定作者',
};

function defaultDeliveryPolicy() {
  return {
    verification: {
      mode: 'batch',
      batchSize: 3,
      maxWaitMinutes: 10,
      targetPreference: 'auto',
      urgentLabels: ['P0', 'urgent', 'hotfix'],
      allowInvestigationRealDevice: true,
    },
    pr: {
      mode: 'batch',
      maxIssuesPerPr: 5,
      maxFilesPerPr: 25,
      maxLinesPerPr: 1200,
      splitCrossRepoIssues: true,
      openPrScope: 'all',
      openPrAuthors: [],
      excludeDraftPrs: true,
      repoOpenPrLimits: [],
    },
  };
}

function normalizeRepoPrQuotaEntry(entry) {
  const out = {
    repository: String(entry?.repository || '').trim(),
    maxOpenPrs: Number.isFinite(Number(entry?.maxOpenPrs)) ? Number(entry.maxOpenPrs) : 2,
  };
  if (entry?.scope === 'all' || entry?.scope === 'authors') {
    out.scope = entry.scope;
  }
  if (Array.isArray(entry?.authors)) {
    out.authors = entry.authors.map(item => String(item || '').trim()).filter(Boolean);
  }
  if (typeof entry?.excludeDraftPrs === 'boolean') {
    out.excludeDraftPrs = entry.excludeDraftPrs;
  }
  return out;
}

function normalizeDeliveryPolicy(raw) {
  const d = defaultDeliveryPolicy();
  if (!raw || typeof raw !== 'object') return d;
  const v = raw.verification && typeof raw.verification === 'object' ? raw.verification : {};
  const p = raw.pr && typeof raw.pr === 'object' ? raw.pr : {};
  return {
    verification: {
      mode: v.mode === 'per_issue' || v.mode === 'batch' || v.mode === 'manual' ? v.mode : d.verification.mode,
      batchSize: Number.isFinite(Number(v.batchSize)) ? Number(v.batchSize) : d.verification.batchSize,
      maxWaitMinutes: Number.isFinite(Number(v.maxWaitMinutes)) ? Number(v.maxWaitMinutes) : d.verification.maxWaitMinutes,
      targetPreference: v.targetPreference === 'auto' || v.targetPreference === 'remote_only' || v.targetPreference === 'allow_local'
        ? v.targetPreference
        : d.verification.targetPreference,
      urgentLabels: Array.isArray(v.urgentLabels)
        ? v.urgentLabels.map(item => String(item || '').trim()).filter(Boolean)
        : [...d.verification.urgentLabels],
      allowInvestigationRealDevice: typeof v.allowInvestigationRealDevice === 'boolean'
        ? v.allowInvestigationRealDevice
        : d.verification.allowInvestigationRealDevice,
    },
    pr: {
      mode: p.mode === 'per_issue' || p.mode === 'batch' || p.mode === 'hybrid_on_quota' ? p.mode : d.pr.mode,
      maxIssuesPerPr: Number.isFinite(Number(p.maxIssuesPerPr)) ? Number(p.maxIssuesPerPr) : d.pr.maxIssuesPerPr,
      maxFilesPerPr: Number.isFinite(Number(p.maxFilesPerPr)) ? Number(p.maxFilesPerPr) : d.pr.maxFilesPerPr,
      maxLinesPerPr: Number.isFinite(Number(p.maxLinesPerPr)) ? Number(p.maxLinesPerPr) : d.pr.maxLinesPerPr,
      splitCrossRepoIssues: typeof p.splitCrossRepoIssues === 'boolean'
        ? p.splitCrossRepoIssues
        : d.pr.splitCrossRepoIssues,
      openPrScope: p.openPrScope === 'authors' || p.openPrScope === 'all' ? p.openPrScope : d.pr.openPrScope,
      openPrAuthors: Array.isArray(p.openPrAuthors)
        ? p.openPrAuthors.map(item => String(item || '').trim()).filter(Boolean)
        : [...d.pr.openPrAuthors],
      excludeDraftPrs: typeof p.excludeDraftPrs === 'boolean'
        ? p.excludeDraftPrs
        : d.pr.excludeDraftPrs,
      repoOpenPrLimits: Array.isArray(p.repoOpenPrLimits)
        ? p.repoOpenPrLimits.map(normalizeRepoPrQuotaEntry)
        : [],
    },
  };
}

function normalizeDeliveryForSave(draft) {
  const v = draft?.verification || {};
  const p = draft?.pr || {};
  return {
    verification: {
      mode: v.mode || 'batch',
      batchSize: Math.trunc(Number(v.batchSize)),
      maxWaitMinutes: Math.trunc(Number(v.maxWaitMinutes)),
      targetPreference: v.targetPreference || 'auto',
      urgentLabels: Array.isArray(v.urgentLabels) ? v.urgentLabels.map(x => String(x || '').trim()).filter(Boolean) : [],
      allowInvestigationRealDevice: Boolean(v.allowInvestigationRealDevice),
    },
    pr: {
      mode: p.mode || 'batch',
      maxIssuesPerPr: Math.trunc(Number(p.maxIssuesPerPr)),
      maxFilesPerPr: Math.trunc(Number(p.maxFilesPerPr)),
      maxLinesPerPr: Math.trunc(Number(p.maxLinesPerPr)),
      splitCrossRepoIssues: Boolean(p.splitCrossRepoIssues),
      openPrScope: p.openPrScope === 'authors' ? 'authors' : 'all',
      openPrAuthors: Array.isArray(p.openPrAuthors) ? p.openPrAuthors.map(x => String(x || '').trim()).filter(Boolean) : [],
      excludeDraftPrs: p.excludeDraftPrs !== false,
      repoOpenPrLimits: Array.isArray(p.repoOpenPrLimits)
        ? p.repoOpenPrLimits.map(entry => {
            const out = {
              repository: String(entry?.repository || '').trim(),
              maxOpenPrs: Math.trunc(Number(entry?.maxOpenPrs)),
            };
            if (entry?.scope === 'all' || entry?.scope === 'authors') {
              out.scope = entry.scope;
            }
            if (Array.isArray(entry?.authors)) {
              out.authors = entry.authors.map(x => String(x || '').trim()).filter(Boolean);
            }
            if (typeof entry?.excludeDraftPrs === 'boolean') {
              out.excludeDraftPrs = entry.excludeDraftPrs;
            }
            return out;
          })
        : [],
    },
  };
}

let intakeModalOpen = false;
let intakeActiveTab = 'intake';
let intakeConfigLoaded = false;
let intakeConfigLoading = false;
let intakeConfigData = null;
let intakeSelectedProjectId = '';
let intakeDraftRepos = [];
let intakeSavedReposJson = '[]';
let intakeDraftDelivery = defaultDeliveryPolicy();
let intakeSavedDeliveryJson = JSON.stringify(defaultDeliveryPolicy());
let intakePreviewData = null;
let intakePreviewLoading = false;
let intakePreviewPending = false;
let intakePreviewError = '';
let intakePreviewTimer = null;
let intakePreviewSeq = 0;
let intakeSaving = false;
let intakeBannerState = null;
let intakePendingCommitters = [];
let deliveryPendingCommitters = [];
let intakeReasonMode = 'short';
let intakeExpandedReasons = new Set();
let intakeTroubleshootQuery = '';
let intakeConfirmOpen = false;
let intakeUnsavedAction = null;
let intakeRepoUidSeq = 0;
let intakeRepoUidMap = new WeakMap();
let intakeRepoUiState = new Map();

let remoteNodesLoaded = false;
let remoteNodesLoading = false;
let remoteNodesConfigData = null;
let remoteNodesDraft = { mcpPublicHost: '', localMaxConcurrentWorkers: '', nodes: [] };
let remoteNodesSavedJson = JSON.stringify({ mcpPublicHost: '', localMaxConcurrentWorkers: null, nodes: [] });
let remoteNodeUiState = new Map();
let remoteNodeProbeResults = new Map();
let remoteNodeProbingKey = '';
let remoteNodeSkillResults = new Map();
let remoteNodeSkillBusyKey = '';
let remoteNodeUidSeq = 0;

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function getIntakeRepoUid(repo) {
  let uid = intakeRepoUidMap.get(repo);
  if (!uid) {
    uid = 'repo-' + (++intakeRepoUidSeq);
    intakeRepoUidMap.set(repo, uid);
  }
  return uid;
}

function getRepoUiState(repo) {
  const uid = getIntakeRepoUid(repo);
  let state = intakeRepoUiState.get(uid);
  if (!state) {
    const initialTypes = Array.isArray(repo?.criteria?.taskTypes) && repo.criteria.taskTypes.length
      ? [...repo.criteria.taskTypes]
      : ['bug'];
    state = {
      advancedOpen: false,
      lastTaskTypes: initialTypes,
      labelOp: 'labelsAll',
      labelQuery: '',
      assigneeQuery: '',
    };
    intakeRepoUiState.set(uid, state);
  }
  return state;
}

function defaultRepositoryConfig() {
  return {
    name: '',
    criteria: {
      states: ['open'],
      assigneesAny: [],
      taskTypes: ['bug'],
      labelsAll: [],
      labelsAny: [],
      labelsNone: ['needs-qa', 'qa-verified', 'in-progress'],
      nativeTypes: { Bug: 'bug', Feature: 'feature' },
      typeLabels: { bug: 'bug', enhancement: 'feature' },
    },
  };
}

function currentIntakeProject() {
  if (!intakeConfigData || !Array.isArray(intakeConfigData.projects)) return null;
  return intakeConfigData.projects.find(item => item.id === intakeSelectedProjectId)
    || intakeConfigData.projects[0]
    || null;
}

function isIntakeEditable() {
  return Boolean((intakeConfigData?.configured && intakeConfigData?.editable)
    || (remoteNodesConfigData?.configured && remoteNodesConfigData?.editable));
}

function isRemoteNodesEditable() {
  return Boolean(remoteNodesConfigData?.configured && remoteNodesConfigData?.editable);
}

function normalizeConcurrencyInputText(value) {
  if (value === null || value === undefined || value === '') return '';
  return String(value).trim();
}

function parseConcurrencyLimitValue(rawText) {
  const trimmed = String(rawText ?? '').trim();
  if (!trimmed) return { ok: true, value: null };
  if (!/^\d+$/.test(trimmed)) return { ok: false, value: trimmed };
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 64) return { ok: false, value: trimmed };
  return { ok: true, value: parsed };
}

function formatConcurrencyLabel(value) {
  if (value === null || value === undefined || value === '') return '不限';
  return String(value);
}

function normalizeRemoteNodeDraftItem(item, fallbackUid) {
  const projectDirectories = {};
  if (item && item.projectDirectories && typeof item.projectDirectories === 'object') {
    for (const [k, v] of Object.entries(item.projectDirectories)) {
      const key = String(k || '').trim();
      const val = String(v || '').trim();
      if (key && val) projectDirectories[key] = val;
    }
  }
  return {
    uid: item?.uid || fallbackUid || ('rnode-' + (++remoteNodeUidSeq)),
    isNew: Boolean(item?.isNew),
    name: String(item?.name || '').trim(),
    sshTarget: String(item?.sshTarget || '').trim(),
    host: String(item?.host || '').trim(),
    sshArgsText: Array.isArray(item?.sshArgs)
      ? item.sshArgs.join(' ')
      : String(item?.sshArgsText || '').trim(),
    remoteHome: String(item?.remoteHome || '').trim(),
    remoteDataDir: String(item?.remoteDataDir || '').trim(),
    remoteSkillPath: String(item?.remoteSkillPath || '').trim(),
    agyExecutable: String(item?.agyExecutable || '').trim(),
    maxConcurrentWorkers: normalizeConcurrencyInputText(item?.maxConcurrentWorkers),
    projectDirectories,
    activeWorkCount: Number(item?.activeWorkCount || 0),
    queuedCount: Number(item?.queuedCount || 0),
    workerProfilesEnabled: Boolean(item?.workerProfilesEnabled),
    mcpListeningPort: item?.mcpListeningPort ?? null,
  };
}

function canonicalRemoteNodesDraft(draft) {
  const nodes = Array.isArray(draft?.nodes) ? draft.nodes : [];
  const localLimit = parseConcurrencyLimitValue(draft?.localMaxConcurrentWorkers);
  return {
    mcpPublicHost: String(draft?.mcpPublicHost || '').trim(),
    localMaxConcurrentWorkers: localLimit.value,
    nodes: nodes.map(item => {
      const dirs = {};
      for (const key of Object.keys(item.projectDirectories || {}).sort()) {
        const val = String(item.projectDirectories[key] || '').trim();
        if (val) dirs[key] = val;
      }
      const nodeLimit = parseConcurrencyLimitValue(item?.maxConcurrentWorkers);
      return {
        name: String(item.name || '').trim(),
        sshTarget: String(item.sshTarget || '').trim(),
        host: String(item.host || '').trim(),
        sshArgs: String(item.sshArgsText || '').trim().split(/\s+/).filter(Boolean),
        remoteHome: String(item.remoteHome || '').trim(),
        remoteDataDir: String(item.remoteDataDir || '').trim(),
        remoteSkillPath: String(item.remoteSkillPath || '').trim(),
        agyExecutable: String(item.agyExecutable || '').trim(),
        maxConcurrentWorkers: nodeLimit.value,
        projectDirectories: dirs,
      };
    }),
  };
}

function isRemoteNodesDirty() {
  return JSON.stringify(canonicalRemoteNodesDraft(remoteNodesDraft)) !== remoteNodesSavedJson;
}

function isReposDirty() {
  return JSON.stringify(intakeDraftRepos) !== intakeSavedReposJson;
}

function isDeliveryDirty() {
  return JSON.stringify(intakeDraftDelivery) !== intakeSavedDeliveryJson;
}

function isIntakeDirty() {
  return isReposDirty() || isDeliveryDirty() || isRemoteNodesDirty();
}

function normalizeBannerKind(kind) {
  if (kind === 'ok' || kind === 'success') return 'ok';
  if (kind === 'warn' || kind === 'warning') return 'warn';
  if (kind === 'info') return 'info';
  return 'err';
}

function setIntakeBanner(kind, message) {
  intakeBannerState = message ? { kind: normalizeBannerKind(kind || 'err'), message: String(message) } : null;
  renderIntakeBanner();
}

function renderIntakeBanner() {
  const banner = $('intake-modal-banner');
  if (!banner) return;
  if (!intakeBannerState || !intakeBannerState.message) {
    banner.hidden = true;
    banner.textContent = '';
    banner.className = 'intake-banner';
    return;
  }
  banner.hidden = false;
  banner.className = 'intake-banner ' + normalizeBannerKind(intakeBannerState.kind);
  banner.textContent = intakeBannerState.message;
}

function formatSyncTimeLabel(ts) {
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return '暂无缓存同步';
  const diffSec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (diffSec < 60) return '缓存刚刚同步';
  if (diffSec < 3600) return '缓存同步于 ' + Math.round(diffSec / 60) + ' 分钟前';
  if (diffSec < 86400) return '缓存同步于 ' + Math.round(diffSec / 3600) + ' 小时前';
  return '缓存同步于 ' + Math.round(diffSec / 86400) + ' 天前';
}

function getTrustLevelForType(typeName) {
  const project = currentIntakeProject();
  const trust = project?.trust;
  if (!trust) return typeName === 'bug' ? 'auto' : 'supervised';
  if (trust.byTaskType && trust.byTaskType[typeName]) return trust.byTaskType[typeName];
  return trust.fallback || 'supervised';
}

function getProjectFacets(kind) {
  const project = currentIntakeProject();
  const facets = project?.facets?.[kind];
  if (Array.isArray(facets) && facets.length) return facets;
  const fallback = project?.suggestions?.[kind] || [];
  return fallback.map(value => ({ value, count: 0 }));
}

function updateIntakeTriggerBadge() {
  const btn = $('intake-rules-btn');
  const badge = $('intake-rules-badge');
  if (!btn) return;
  const configured = Boolean(snapshot?.intakeRulesConfigured || snapshot?.remoteNodesConfigured);
  btn.hidden = !configured;
  if (!configured || !badge) return;
  if (!intakeConfigData || !Array.isArray(intakeConfigData.projects)) {
    badge.hidden = true;
    return;
  }
  const totalRepos = intakeConfigData.projects.reduce((sum, proj) => sum + (proj.repositories?.length || 0), 0);
  badge.hidden = false;
  badge.textContent = totalRepos + ' 仓';
}

function applyRemoteNodesSnapshot(payload, preserveDirty) {
  remoteNodesConfigData = payload;
  remoteNodesLoaded = true;
  if (!preserveDirty || !isRemoteNodesDirty()) {
    const nextNodes = Array.isArray(payload?.nodes)
      ? payload.nodes.map(item => normalizeRemoteNodeDraftItem({ ...item, isNew: false }))
      : [];
    remoteNodesDraft = {
      mcpPublicHost: String(payload?.mcpCallback?.publicHost || '').trim(),
      localMaxConcurrentWorkers: normalizeConcurrencyInputText(payload?.localNode?.maxConcurrentWorkers),
      nodes: nextNodes,
    };
    remoteNodesSavedJson = JSON.stringify(canonicalRemoteNodesDraft(remoteNodesDraft));
  }
}

async function loadRemoteNodes(forceRefresh) {
  if (remoteNodesLoading) return;
  if (!forceRefresh && !snapshot?.remoteNodesConfigured && !remoteNodesConfigData?.configured && !intakeModalOpen) return;
  remoteNodesLoading = true;
  try {
    const response = await fetch('/api/remote-nodes');
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(payload?.error || ('加载远端节点配置失败 · HTTP ' + response.status));
    }
    applyRemoteNodesSnapshot(payload, intakeModalOpen);
  } catch (error) {
    if (intakeModalOpen && intakeActiveTab === 'nodes') {
      setIntakeBanner('err', error?.message || String(error));
    }
  } finally {
    remoteNodesLoading = false;
    if (intakeModalOpen) renderIntakeModal();
  }
}

function syncIntakeTrigger() {
  updateIntakeTriggerBadge();
  if (snapshot?.intakeRulesConfigured && !intakeConfigLoaded && !intakeConfigLoading) {
    void loadIntakeRules(false);
  }
  if (snapshot?.remoteNodesConfigured && !remoteNodesLoaded && !remoteNodesLoading) {
    void loadRemoteNodes(false);
  }
}

function selectIntakeProject(projectId) {
  const projects = intakeConfigData?.projects || [];
  const picked = projects.find(item => item.id === projectId) || projects[0] || null;
  intakeSelectedProjectId = picked ? picked.id : '';
  intakeDraftRepos = picked ? cloneJson(picked.repositories || []) : [];
  intakeSavedReposJson = JSON.stringify(intakeDraftRepos);
  intakeDraftDelivery = normalizeDeliveryPolicy(picked?.delivery);
  intakeSavedDeliveryJson = JSON.stringify(intakeDraftDelivery);
  intakePreviewData = picked?.preview ? cloneJson(picked.preview) : null;
  intakePreviewError = '';
  intakePreviewLoading = false;
  intakePreviewPending = false;
  intakeExpandedReasons = new Set();
  intakeTroubleshootQuery = '';
  intakeConfirmOpen = false;
  intakeUnsavedAction = null;
  intakeRepoUiState = new Map();
  setIntakeBanner(null, '');
  renderIntakeModal();
}

async function loadIntakeRules(openAfter) {
  if (intakeConfigLoading) return;
  intakeConfigLoading = true;
  if (openAfter) {
    renderIntakeModal();
  }
  try {
    const response = await fetch('/api/intake-rules');
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(payload?.error || ('加载接单规则失败 · HTTP ' + response.status));
    }
    intakeConfigData = payload;
    intakeConfigLoaded = true;
    updateIntakeTriggerBadge();
    if (!intakeModalOpen || !isIntakeDirty()) {
      const preferredId = intakeSelectedProjectId || projectFilter || payload.projects?.[0]?.id || '';
      selectIntakeProject(preferredId);
    }
    if (!payload.editable && payload.readonlyReason) {
      setIntakeBanner('warn', payload.readonlyReason);
    }
  } catch (error) {
    if (openAfter || intakeModalOpen) {
      setIntakeBanner('err', error?.message || String(error));
    }
  } finally {
    intakeConfigLoading = false;
    if (intakeModalOpen) renderIntakeModal();
  }
}

function flushPendingChipInputs() {
  let changed = false;
  for (const fn of [...intakePendingCommitters, ...deliveryPendingCommitters]) {
    try {
      if (fn()) changed = true;
    } catch {}
  }
  return changed;
}

function isIntakePreviewStale() {
  return Boolean(intakePreviewPending || intakePreviewLoading);
}

function syncStaleIndicator() {
  const staleBar = $('intake-stale-bar');
  const previewBody = $('intake-preview-body');
  const stale = isIntakePreviewStale() && Boolean(intakePreviewData);
  if (staleBar) staleBar.hidden = !stale;
  if (previewBody) setClass(previewBody, 'stale', stale);
}

function scheduleIntakePreview(immediate) {
  if (intakePreviewTimer && typeof window.clearTimeout === 'function') {
    window.clearTimeout(intakePreviewTimer);
    intakePreviewTimer = null;
  }
  if (!intakeModalOpen || !intakeConfigData?.configured || !intakeSelectedProjectId) return;
  const run = () => {
    intakePreviewTimer = null;
    intakePreviewPending = false;
    void runIntakePreview();
  };
  if (immediate || typeof window.setTimeout !== 'function') {
    intakePreviewPending = false;
    run();
  } else {
    intakePreviewPending = true;
    syncStaleIndicator();
    renderIntakeFooter();
    intakePreviewTimer = window.setTimeout(run, 260);
  }
}

function analyzeStaticPolicy(repos) {
  const issues = [];
  const list = Array.isArray(repos) ? repos : [];
  for (let idx = 0; idx < list.length; idx++) {
    const repo = list[idx];
    const repoName = String(repo?.name || '').trim() || ('第 ' + (idx + 1) + ' 个仓库');
    const c = repo?.criteria || {};
    const states = Array.isArray(c.states) ? c.states : [];
    const labelsAll = Array.isArray(c.labelsAll) ? c.labelsAll : [];
    const labelsAny = Array.isArray(c.labelsAny) ? c.labelsAny : [];
    const labelsNone = Array.isArray(c.labelsNone) ? c.labelsNone : [];
    if (states.length > 0 && c.taskTypes !== null && Array.isArray(c.taskTypes) && c.taskTypes.length === 0) {
      issues.push({
        repoIdx: idx,
        severity: 'error',
        code: 'empty_task_types',
        message: '已选择「限定类型」但未勾选任何任务类型，规则将永不命中。',
      });
    }
    const excluded = new Set(labelsNone);
    const seenConflict = new Set();
    for (const label of [...labelsAll, ...labelsAny]) {
      if (excluded.has(label) && !seenConflict.has(label)) {
        seenConflict.add(label);
        issues.push({
          repoIdx: idx,
          severity: 'error',
          code: 'label_polarity_conflict',
          label,
          message: '标签「' + label + '」同时出现在包含与排除条件中，规则将永不命中。',
        });
      }
    }
    const uniqueLabels = [...new Set([...labelsAll, ...labelsAny, ...labelsNone])];
    const byLower = new Map();
    for (const label of uniqueLabels) {
      const lower = label.toLowerCase();
      const group = byLower.get(lower) || [];
      group.push(label);
      byLower.set(lower, group);
    }
    for (const group of byLower.values()) {
      if (group.length > 1) {
        issues.push({
          repoIdx: idx,
          severity: 'warn',
          code: 'case_variant_label',
          label: group[0],
          message: '标签区分大小写，草稿同时包含近似项：' + group.join(' / ') + '，请确认是否误填。',
        });
      }
    }
  }
  return issues;
}

function validateDraftLocally() {
  const seen = new Set();
  for (let idx = 0; idx < intakeDraftRepos.length; idx++) {
    const name = String(intakeDraftRepos[idx]?.name || '').trim();
    if (!name) return '第 ' + (idx + 1) + ' 个仓库名称不能为空，请填写 owner/repo';
    if (!/^[\w.-]+\/[\w.-]+$/.test(name)) return '仓库「' + name + '」格式无效，应为 owner/repo（例如 crysound/OpenTest）';
    const norm = name.toLowerCase();
    if (seen.has(norm)) return '仓库「' + name + '」重复配置，请移除重复项';
    seen.add(norm);
  }
  const staticErr = analyzeStaticPolicy(intakeDraftRepos).find(item => item.severity === 'error');
  if (staticErr) return staticErr.message;
  return null;
}

function collectHighRiskReasons() {
  const reasons = [];
  const newly = Number(intakePreviewData?.wouldNewlyMatchCount || 0);
  if (newly >= 10) {
    reasons.push('预计一次性新增接单 ' + newly + ' 条（达到 ≥ 10 条高风险阈值）。');
  }
  for (const repo of intakeDraftRepos) {
    const c = repo?.criteria || {};
    const states = Array.isArray(c.states) ? c.states : [];
    if (!states.length) continue;
    const name = String(repo.name || '').trim() || '未命名仓库';
    if (states.includes('closed')) {
      reasons.push('仓库 ' + name + ' 开启了「已关闭（closed）」状态，可能批量接手历史已关闭工单。');
    }
    const assignees = Array.isArray(c.assigneesAny) ? c.assigneesAny : [];
    const lAll = Array.isArray(c.labelsAll) ? c.labelsAll : [];
    const lAny = Array.isArray(c.labelsAny) ? c.labelsAny : [];
    if (assignees.length === 0 && lAll.length === 0 && lAny.length === 0) {
      reasons.push('仓库 ' + name + ' 未限定经办人与包含标签，将接手该仓库全部符合类型与状态的工单。');
    }
  }
  return reasons;
}

async function runIntakePreview() {
  if (!intakeSelectedProjectId || !intakeConfigData?.configured) return;
  const localErr = validateDraftLocally();
  if (localErr) {
    intakePreviewLoading = false;
    intakePreviewPending = false;
    intakePreviewError = localErr;
    syncStaleIndicator();
    renderIntakePreview();
    renderIntakeFooter();
    return;
  }
  const seq = ++intakePreviewSeq;
  intakePreviewLoading = true;
  intakePreviewPending = false;
  intakePreviewError = '';
  syncStaleIndicator();
  renderIntakeFooter();
  if (!intakePreviewData) renderIntakePreview();
  try {
    const bodyObj = {
      projectId: intakeSelectedProjectId,
      repositories: intakeDraftRepos,
    };
    const tsQuery = String(intakeTroubleshootQuery || '').trim();
    if (tsQuery) bodyObj.troubleshootIssue = tsQuery;
    const response = await commandFetch('/api/intake-rules/preview', {
      method: 'POST',
      body: JSON.stringify(bodyObj),
    });
    if (seq !== intakePreviewSeq) return;
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      intakePreviewError = payload?.error || ('预览失败 · HTTP ' + response.status);
    } else {
      intakePreviewData = payload;
      intakePreviewError = '';
    }
  } catch (error) {
    if (seq !== intakePreviewSeq) return;
    intakePreviewError = error?.message || String(error);
  } finally {
    if (seq === intakePreviewSeq) {
      intakePreviewLoading = false;
      syncStaleIndicator();
      renderIntakePreview();
      renderIntakeHeaderPills();
      renderIntakeFooter();
    }
  }
}

function captureIntakeFocusState() {
  const active = document.activeElement;
  if (!active || !active.dataset || !active.dataset.intakeFocus) return null;
  return {
    key: active.dataset.intakeFocus,
    start: typeof active.selectionStart === 'number' ? active.selectionStart : null,
    end: typeof active.selectionEnd === 'number' ? active.selectionEnd : null,
  };
}

function restoreIntakeFocusState(saved) {
  if (!saved || !saved.key) return;
  const root = $('intake-repo-list');
  if (!root || typeof root.querySelectorAll !== 'function') return;
  const candidates = root.querySelectorAll('[data-intake-focus]');
  for (const el of candidates) {
    if (el?.dataset?.intakeFocus === saved.key) {
      if (typeof el.focus === 'function') el.focus();
      if (saved.start !== null && typeof el.setSelectionRange === 'function') {
        try { el.setSelectionRange(saved.start, saved.end ?? saved.start); } catch {}
      }
      return;
    }
  }
}

function onIntakeDraftMutated(options) {
  const rerenderEditor = options?.rerenderEditor !== false;
  const focusState = rerenderEditor ? captureIntakeFocusState() : null;
  setIntakeBanner(!isIntakeEditable() && intakeConfigData?.readonlyReason ? 'warn' : null, !isIntakeEditable() ? intakeConfigData?.readonlyReason : '');
  if (rerenderEditor) {
    renderIntakeRepoList();
    restoreIntakeFocusState(focusState);
  }
  renderIntakeHeaderPills();
  renderIntakeFooter();
  scheduleIntakePreview(Boolean(options?.immediatePreview));
}

function splitInputTokens(raw) {
  return String(raw || '')
    .split(/[,，;\n]+/)
    .map(item => item.trim())
    .filter(Boolean);
}

function createSearchableCombobox(options) {
  const {
    facets,
    selectedValues,
    blockedValues,
    blockedReason,
    caseSensitive,
    placeholder,
    focusKey,
    initialQuery,
    mode,
    onQueryChange,
    onCommitTokens,
    disabled,
  } = options;
  const isValueMode = mode === 'value';

  const wrap = node('div', 'intake-combo-wrap');
  const input = node('input', 'intake-combo-input');
  input.type = 'text';
  input.value = initialQuery || '';
  input.placeholder = placeholder || '输入关键词搜索或回车添加…';
  input.disabled = Boolean(disabled);
  if (focusKey) input.dataset.intakeFocus = focusKey;
  if (typeof input.setAttribute === 'function') {
    input.setAttribute('role', 'combobox');
    input.setAttribute('aria-autocomplete', 'list');
    input.setAttribute('aria-expanded', 'false');
  }

  const caseTag = node('span', 'intake-combo-case', caseSensitive ? '区分大小写' : '忽略大小写');
  const menu = node('div', 'intake-combo-menu');
  menu.hidden = true;

  let menuOpen = false;
  let activeIdx = 0;

  const selectedSet = new Set(caseSensitive ? (selectedValues || []) : (selectedValues || []).map(v => v.toLowerCase()));
  const blockedSet = new Set(caseSensitive ? (blockedValues || []) : (blockedValues || []).map(v => v.toLowerCase()));
  const allFacets = Array.isArray(facets) ? facets : [];

  const isSelected = val => selectedSet.has(caseSensitive ? val : val.toLowerCase());
  const isBlocked = val => blockedSet.has(caseSensitive ? val : val.toLowerCase());

  const filteredOptions = () => {
    const q = String(input.value || '').trim().toLowerCase();
    return allFacets.filter(item => {
      if (isSelected(item.value)) return false;
      if (!q) return true;
      return item.value.toLowerCase().includes(q);
    });
  };

  const closeMenu = () => {
    menuOpen = false;
    menu.hidden = true;
    if (typeof input.setAttribute === 'function') input.setAttribute('aria-expanded', 'false');
  };

  const renderMenu = () => {
    const matches = filteredOptions();
    const qRaw = String(input.value || '').trim();
    const frag = document.createDocumentFragment();
    const head = node('div', 'intake-combo-menu-head');
    head.append(
      node('span', '', '候选项（按频次排序 · ↑↓ 导航 · Enter 添加）'),
      node('span', 'tnum', '匹配 ' + matches.length + ' / ' + allFacets.length),
    );
    frag.append(head);

    const list = node('div', 'intake-combo-list');
    const visible = matches.slice(0, 30);
    const selectableIndices = [];
    visible.forEach((item, idx) => {
      if (!isBlocked(item.value)) selectableIndices.push(idx);
    });
    if (selectableIndices.length && !selectableIndices.includes(activeIdx)) {
      activeIdx = selectableIndices[0];
    }

    if (!visible.length) {
      const emptyMsg = qRaw
        ? '无匹配历史项，按 Enter 直接添加「' + qRaw + '」'
        : '暂无更多历史候选项，可直接输入新值并按 Enter 添加';
      list.append(node('div', 'intake-chip-empty', emptyMsg));
    } else {
      visible.forEach((item, idx) => {
        const blocked = isBlocked(item.value);
        const opt = node('button', 'intake-combo-opt' + (!blocked && idx === activeIdx ? ' focused' : ''));
        opt.type = 'button';
        opt.disabled = blocked;
        const left = node('span', 'intake-combo-opt-left');
        left.append(node('span', '', blocked ? '⊘' : '+'));
        const valSpan = node('span', 'mono', item.value);
        left.append(valSpan);
        if (blocked && blockedReason) {
          left.append(node('span', 'intake-field-help', blockedReason));
        }
        opt.append(left);
        if (item.count > 0) {
          opt.append(node('span', 'intake-combo-facet tnum', item.count + ' 条'));
        }
        if (!blocked) {
          opt.addEventListener('mousedown', event => {
            if (event && typeof event.preventDefault === 'function') event.preventDefault();
          });
          opt.addEventListener('click', () => {
            if (isValueMode) {
              input.value = item.value;
              closeMenu();
              onCommitTokens([item.value]);
            } else {
              input.value = '';
              if (onQueryChange) onQueryChange('');
              closeMenu();
              onCommitTokens([item.value]);
            }
          });
        }
        list.append(opt);
      });
    }
    frag.append(list);

    if (caseSensitive && qRaw) {
      const caseMatch = allFacets.find(item => item.value.toLowerCase() === qRaw.toLowerCase() && item.value !== qRaw);
      if (caseMatch) {
        frag.append(node(
          'div',
          'intake-combo-hint',
          '大小写敏感：仓库存在「' + caseMatch.value + '」（' + caseMatch.count + ' 条），与当前输入「' + qRaw + '」大小写不同。',
        ));
      }
    }

    menu.replaceChildren(frag);
    menu.hidden = !menuOpen;
    if (typeof input.setAttribute === 'function') input.setAttribute('aria-expanded', String(menuOpen));
  };

  const commitRaw = () => {
    const tokens = splitInputTokens(input.value);
    if (!tokens.length) return false;
    if (!isValueMode) {
      input.value = '';
      if (onQueryChange) onQueryChange('');
    }
    closeMenu();
    return Boolean(onCommitTokens(tokens));
  };

  if (!disabled) {
    if (!isValueMode) intakePendingCommitters.push(commitRaw);
    input.addEventListener('focus', () => {
      menuOpen = true;
      renderMenu();
    });
    input.addEventListener('input', () => {
      if (onQueryChange) onQueryChange(input.value);
      menuOpen = true;
      activeIdx = 0;
      renderMenu();
    });
    input.addEventListener('keydown', event => {
      if (!event) return;
      const visible = filteredOptions().slice(0, 30);
      if (event.key === 'ArrowDown') {
        if (typeof event.preventDefault === 'function') event.preventDefault();
        menuOpen = true;
        for (let step = 1; step <= visible.length; step++) {
          const next = (activeIdx + step) % Math.max(1, visible.length);
          if (visible[next] && !isBlocked(visible[next].value)) { activeIdx = next; break; }
        }
        renderMenu();
        return;
      }
      if (event.key === 'ArrowUp') {
        if (typeof event.preventDefault === 'function') event.preventDefault();
        menuOpen = true;
        for (let step = 1; step <= visible.length; step++) {
          const next = (activeIdx - step + visible.length) % Math.max(1, visible.length);
          if (visible[next] && !isBlocked(visible[next].value)) { activeIdx = next; break; }
        }
        renderMenu();
        return;
      }
      if (event.key === 'Escape') {
        if (menuOpen) {
          if (typeof event.stopPropagation === 'function') event.stopPropagation();
          closeMenu();
        }
        return;
      }
      if (event.key === 'Enter') {
        if (typeof event.preventDefault === 'function') event.preventDefault();
        const picked = menuOpen && visible[activeIdx] && !isBlocked(visible[activeIdx].value) && !String(input.value || '').includes(',')
          ? visible[activeIdx].value
          : null;
        if (picked && String(input.value || '').trim().toLowerCase() !== picked.toLowerCase()) {
          if (isValueMode) {
            input.value = picked;
          } else {
            input.value = '';
            if (onQueryChange) onQueryChange('');
          }
          closeMenu();
          onCommitTokens([picked]);
        } else {
          commitRaw();
        }
      }
    });
    input.addEventListener('blur', () => {
      closeMenu();
    });
  }

  wrap.append(input, caseTag, menu);
  return { element: wrap, input, commitRaw };
}

function renderMappingEditor(options) {
  const { title, help, record, keyPlaceholder, valuePlaceholder, keyFacets, editable, focusPrefix, onChange } = options;
  const wrap = node('div', 'intake-field');
  const head = node('div', 'intake-field-head');
  head.append(node('span', 'intake-field-label', title));
  if (help) head.append(node('span', 'intake-field-help', help));
  wrap.append(head);

  const list = node('div', 'intake-map-list');
  const entries = Object.entries(record || {});
  if (!entries.length) {
    list.append(node('span', 'intake-chip-empty', '暂无映射规则'));
  } else {
    for (const [k, v] of entries) {
      const row = node('div', 'intake-map-row');
      const kEl = node('input', 'intake-text-input mono');
      kEl.type = 'text';
      kEl.value = k;
      kEl.disabled = true;
      const vEl = node('input', 'intake-text-input mono');
      vEl.type = 'text';
      vEl.value = v;
      vEl.disabled = !editable;
      vEl.dataset.intakeFocus = focusPrefix + ':val:' + k;
      if (editable) {
        vEl.addEventListener('change', () => {
          const nextVal = vEl.value.trim();
          if (!nextVal) {
            vEl.value = v;
            return;
          }
          onChange({ ...record, [k]: nextVal }, { rerenderEditor: false });
        });
      }
      row.append(kEl, node('span', 'intake-map-arrow', '→'), vEl);
      if (editable) {
        const rmBtn = node('button', 'intake-del-btn', '删除');
        rmBtn.type = 'button';
        rmBtn.addEventListener('mousedown', event => {
          if (event && typeof event.preventDefault === 'function') event.preventDefault();
        });
        rmBtn.addEventListener('click', () => {
          const next = { ...record };
          delete next[k];
          onChange(next, { rerenderEditor: true });
        });
        row.append(rmBtn);
      }
      list.append(row);
    }
  }

  if (editable) {
    const addRow = node('div', 'intake-map-row');
    const keyCombo = createSearchableCombobox({
      facets: keyFacets || [],
      selectedValues: Object.keys(record || {}),
      caseSensitive: true,
      mode: 'value',
      placeholder: keyPlaceholder,
      focusKey: focusPrefix + ':newKey',
      onCommitTokens: tokens => {
        if (tokens[0]) {
          keyCombo.input.value = tokens[0];
          if (typeof newVal.focus === 'function') newVal.focus();
        }
        return false;
      },
      disabled: !editable,
    });
    const newKey = keyCombo.input;
    const newVal = node('input', 'intake-text-input mono');
    newVal.type = 'text';
    newVal.placeholder = valuePlaceholder;
    newVal.dataset.intakeFocus = focusPrefix + ':newVal';
    const commitRow = () => {
      const k = newKey.value.trim();
      const v = newVal.value.trim();
      if (!k || !v) return false;
      newKey.value = '';
      newVal.value = '';
      onChange({ ...record, [k]: v }, { rerenderEditor: true });
      return true;
    };
    intakePendingCommitters.push(commitRow);
    newVal.addEventListener('keydown', event => {
      if (event && event.key === 'Enter') {
        if (typeof event.preventDefault === 'function') event.preventDefault();
        commitRow();
      }
    });
    const addBtn = node('button', 'tool-btn', '添加');
    addBtn.type = 'button';
    addBtn.addEventListener('mousedown', event => {
      if (event && typeof event.preventDefault === 'function') event.preventDefault();
    });
    addBtn.addEventListener('click', () => { commitRow(); });
    addRow.append(keyCombo.element, node('span', 'intake-map-arrow', '→'), newVal, addBtn);
    list.append(addRow);
  }

  wrap.append(list);
  return wrap;
}

function makePipelineField(stepNum, label, help, metaText) {
  const field = node('div', 'intake-field');
  const head = node('div', 'intake-field-head');
  const titleRow = node('div', 'intake-field-title-row');
  const left = node('div', 'intake-field-title-left');
  left.append(node('span', 'intake-step-num tnum', String(stepNum)), node('span', 'intake-field-label', label));
  titleRow.append(left);
  if (metaText) titleRow.append(node('span', 'intake-field-meta', metaText));
  head.append(titleRow);
  if (help) head.append(node('span', 'intake-field-help', help));
  const controls = node('div', 'intake-field-controls');
  field.append(head, controls);
  return { field, controls };
}

function renderIntakeRepoList() {
  const container = $('intake-repo-list');
  if (!container) return;
  intakePendingCommitters = [];
  const project = currentIntakeProject();
  const editable = isIntakeEditable();
  const assigneeFacets = getProjectFacets('assignees');
  const labelFacets = getProjectFacets('labels');
  const nativeTypeFacets = getProjectFacets('nativeTypes');
  const repoFacets = getProjectFacets('repositories');
  const staticIssues = analyzeStaticPolicy(intakeDraftRepos);

  if (intakeConfigLoading && !intakeConfigData) {
    container.replaceChildren(node('div', 'empty-box', '正在加载当前接单规则…'));
    return;
  }
  if (!project) {
    container.replaceChildren(node('div', 'empty-box', '当前未找到可配置的托管项目'));
    return;
  }
  if (!intakeDraftRepos.length) {
    const empty = node('div', 'empty-box', '当前项目尚未配置 GitHub 监听仓库（仅接收飞书群手工派单）。点击右上角「+ 添加仓库」即可开启自动接单。');
    container.replaceChildren(empty);
    return;
  }

  const frag = document.createDocumentFragment();
  intakeDraftRepos.forEach((repo, repoIdx) => {
    const criteria = repo.criteria;
    const uiState = getRepoUiState(repo);
    const uid = getIntakeRepoUid(repo);
    const isPaused = !criteria.states || criteria.states.length === 0;
    const card = node('article', 'intake-repo-card' + (isPaused ? ' paused' : ''));
    card.dataset.repoUid = uid;

    // Header: searchable repo combobox + active/paused pill + delete button
    const head = node('div', 'intake-repo-head');
    const otherConfiguredRepos = intakeDraftRepos
      .filter((_, idx) => idx !== repoIdx)
      .map(item => String(item.name || '').trim())
      .filter(Boolean);
    const repoCombo = createSearchableCombobox({
      facets: repoFacets,
      selectedValues: otherConfiguredRepos,
      caseSensitive: false,
      mode: 'value',
      placeholder: 'owner/repo（例如 crysound/OpenTest）',
      focusKey: uid + ':repoName',
      initialQuery: repo.name || '',
      onQueryChange: q => {
        repo.name = q;
        onIntakeDraftMutated({ rerenderEditor: false });
      },
      onCommitTokens: tokens => {
        if (!tokens[0]) return false;
        repo.name = tokens[0];
        repoCombo.input.value = tokens[0];
        onIntakeDraftMutated({ rerenderEditor: false, immediatePreview: true });
        return true;
      },
      disabled: !editable,
    });
    repoCombo.input.className = 'intake-combo-input intake-repo-name-input mono';
    const stateBadge = node('span', 'intake-repo-badge' + (isPaused ? ' paused' : ''), isPaused ? '已暂停接单' : '自动监听中');
    head.append(repoCombo.element, stateBadge);
    if (editable) {
      const delBtn = node('button', 'intake-del-btn', '移除仓库');
      delBtn.type = 'button';
      delBtn.addEventListener('click', () => {
        intakeDraftRepos.splice(repoIdx, 1);
        onIntakeDraftMutated({ immediatePreview: true });
      });
      head.append(delBtn);
    }
    card.append(head);

    const body = node('div', 'intake-repo-body');

    // Inline static policy validation issues for this repo
    const repoStaticIssues = staticIssues.filter(item => item.repoIdx === repoIdx);
    if (repoStaticIssues.length) {
      const valList = node('div', 'intake-validation-list');
      for (const issueItem of repoStaticIssues) {
        const row = node('div', 'intake-validation-item' + (issueItem.severity === 'error' ? ' err' : ''));
        row.append(node('span', '', (issueItem.severity === 'error' ? '✕ ' : '⚠ ') + issueItem.message));
        if (editable && issueItem.code === 'label_polarity_conflict' && issueItem.label) {
          const fixBtn = node('button', 'tool-btn', '从包含中移除');
          fixBtn.type = 'button';
          fixBtn.addEventListener('click', () => {
            criteria.labelsAll = (criteria.labelsAll || []).filter(item => item !== issueItem.label);
            criteria.labelsAny = (criteria.labelsAny || []).filter(item => item !== issueItem.label);
            onIntakeDraftMutated({ immediatePreview: true });
          });
          row.append(fixBtn);
        } else if (editable && issueItem.code === 'empty_task_types') {
          const fixBtn = node('button', 'tool-btn', '恢复上次勾选');
          fixBtn.type = 'button';
          fixBtn.addEventListener('click', () => {
            criteria.taskTypes = uiState.lastTaskTypes.length ? [...uiState.lastTaskTypes] : ['bug'];
            onIntakeDraftMutated({ immediatePreview: true });
          });
          row.append(fixBtn);
        }
        valList.append(row);
      }
      body.append(valList);
    }

    // Pipeline Step 1: Task types + downstream trust level + progressive disclosure mapping
    const typeField = makePipelineField(
      1,
      '工单类型与下游信任级别',
      '先识别工单类型再放行；每个类型旁标注下游执行时的授权信任级别',
      '流水线第 1 步',
    );
    const anyTypeMode = criteria.taskTypes === null;
    const seg = node('div', 'intake-segmented');
    const btnLimited = node('button', 'intake-seg-btn' + (!anyTypeMode ? ' active' : ''), '限定类型');
    btnLimited.type = 'button';
    btnLimited.disabled = !editable;
    btnLimited.addEventListener('click', () => {
      if (criteria.taskTypes === null) {
        criteria.taskTypes = uiState.lastTaskTypes.length ? [...uiState.lastTaskTypes] : ['bug'];
        onIntakeDraftMutated({ immediatePreview: true });
      }
    });
    const btnAny = node('button', 'intake-seg-btn' + (anyTypeMode ? ' active' : ''), '不限类型（全部非 PR）');
    btnAny.type = 'button';
    btnAny.disabled = !editable;
    btnAny.addEventListener('click', () => {
      if (criteria.taskTypes !== null) {
        if (Array.isArray(criteria.taskTypes) && criteria.taskTypes.length) {
          uiState.lastTaskTypes = [...criteria.taskTypes];
        }
        criteria.taskTypes = null;
        onIntakeDraftMutated({ immediatePreview: true });
      }
    });
    seg.append(btnLimited, btnAny);
    typeField.controls.append(seg);

    if (!anyTypeMode) {
      const knownTypes = new Set(['bug', 'feature']);
      for (const v of Object.values(criteria.nativeTypes || {})) knownTypes.add(v);
      for (const v of Object.values(criteria.typeLabels || {})) knownTypes.add(v);
      for (const v of criteria.taskTypes || []) knownTypes.add(v);

      const typeRow = node('div', 'intake-toggle-row');
      for (const typeName of knownTypes) {
        const active = (criteria.taskTypes || []).includes(typeName);
        const trustLevel = getTrustLevelForType(typeName);
        const pill = node('button', 'intake-toggle-pill' + (active ? ' active' : ''));
        pill.type = 'button';
        pill.disabled = !editable;
        pill.dataset.taskType = typeName;
        if (active) pill.append(node('span', '', '✓'));
        pill.append(node('span', 'mono', typeName));
        pill.append(node('span', 'intake-trust-tag ' + trustLevel, TRUST_LEVEL_LABELS[trustLevel] || '人工监督'));
        pill.addEventListener('click', () => {
          const cur = criteria.taskTypes || [];
          const next = active ? cur.filter(item => item !== typeName) : [...cur, typeName];
          criteria.taskTypes = next;
          if (next.length) uiState.lastTaskTypes = [...next];
          onIntakeDraftMutated({ immediatePreview: true });
        });
        typeRow.append(pill);
      }
      typeField.controls.append(typeRow);

      if (editable) {
        const customRow = node('div', 'intake-chip-input-row');
        const customInput = node('input', 'intake-text-input');
        customInput.type = 'text';
        customInput.placeholder = '输入自定义类型名（如 task、perf）回车添加';
        customInput.dataset.intakeFocus = uid + ':customType';
        const commitType = () => {
          const tokens = splitInputTokens(customInput.value);
          if (!tokens.length) return false;
          const cur = [...(criteria.taskTypes || [])];
          let added = false;
          for (const token of tokens) {
            if (!cur.includes(token)) {
              cur.push(token);
              added = true;
            }
          }
          customInput.value = '';
          if (added) {
            criteria.taskTypes = cur;
            uiState.lastTaskTypes = [...cur];
            onIntakeDraftMutated({ immediatePreview: true });
            return true;
          }
          return false;
        };
        intakePendingCommitters.push(commitType);
        customInput.addEventListener('keydown', event => {
          if (event && event.key === 'Enter') {
            if (typeof event.preventDefault === 'function') event.preventDefault();
            commitType();
          }
        });
        const addTypeBtn = node('button', 'tool-btn', '添加类型');
        addTypeBtn.type = 'button';
        addTypeBtn.addEventListener('mousedown', event => {
          if (event && typeof event.preventDefault === 'function') event.preventDefault();
        });
        addTypeBtn.addEventListener('click', () => { commitType(); });
        customRow.append(customInput, addTypeBtn);
        typeField.controls.append(customRow);
      }

      // Progressive Disclosure: Advanced Type Mappings (Preserves open state!)
      const adv = node('div', 'intake-advanced');
      adv.dataset.mappingDisclosure = uid;
      const nativeCount = Object.keys(criteria.nativeTypes || {}).length;
      const labelMapCount = Object.keys(criteria.typeLabels || {}).length;
      const advTrigger = node('button', 'intake-advanced-trigger');
      advTrigger.type = 'button';
      advTrigger.dataset.mappingToggle = uid;
      const advAction = node('span', 'intake-advanced-action', uiState.advancedOpen ? '收起映射配置 ▴' : '展开映射配置 ▾');
      advTrigger.append(
        node('span', '', '类型映射规则 · 原生类型 ' + nativeCount + ' 项 · 标签映射 ' + labelMapCount + ' 项'),
        advAction,
      );
      const advBody = node('div', 'intake-advanced-body');
      advBody.hidden = !uiState.advancedOpen;
      advTrigger.addEventListener('click', () => {
        uiState.advancedOpen = !uiState.advancedOpen;
        advBody.hidden = !uiState.advancedOpen;
        advAction.textContent = uiState.advancedOpen ? '收起映射配置 ▴' : '展开映射配置 ▾';
      });
      advBody.append(
        renderMappingEditor({
          title: 'GitHub 原生类型 → 内部类型',
          help: '将 GitHub Issue 原生 Type 名称映射为内部任务类型',
          record: criteria.nativeTypes || {},
          keyPlaceholder: '原生类型（如 Bug）',
          valuePlaceholder: '内部类型（如 bug）',
          keyFacets: nativeTypeFacets,
          editable,
          focusPrefix: uid + ':nativeMap',
          onChange: (next, opts) => {
            criteria.nativeTypes = next;
            onIntakeDraftMutated({ immediatePreview: true, rerenderEditor: opts?.rerenderEditor !== false });
          },
        }),
        renderMappingEditor({
          title: '标签名 → 内部类型',
          help: '将特定 GitHub 标签识别为对应任务类型',
          record: criteria.typeLabels || {},
          keyPlaceholder: '标签名（如 enhancement）',
          valuePlaceholder: '内部类型（如 feature）',
          keyFacets: labelFacets,
          editable,
          focusPrefix: uid + ':labelMap',
          onChange: (next, opts) => {
            criteria.typeLabels = next;
            onIntakeDraftMutated({ immediatePreview: true, rerenderEditor: opts?.rerenderEditor !== false });
          },
        }),
      );
      adv.append(advTrigger, advBody);
      typeField.controls.append(adv);
    }
    body.append(typeField.field);

    // Pipeline Step 2: States
    const statesField = makePipelineField(
      2,
      '工单状态',
      '全部取消将暂停该仓库自动接单；开启「已关闭」将扫描历史关闭工单并触发高风险复核',
      '全部取消 = 暂停接单',
    );
    const statesRow = node('div', 'intake-toggle-row');
    for (const st of [
      { key: 'open', label: '打开中（Open）', cls: 'state-open' },
      { key: 'closed', label: '已关闭（Closed · 高风险）', cls: 'state-closed' },
    ]) {
      const active = (criteria.states || []).includes(st.key);
      const pill = node('button', 'intake-toggle-pill ' + st.cls + (active ? ' active' : ''), (active ? '✓ ' : '') + st.label);
      pill.type = 'button';
      pill.disabled = !editable;
      pill.dataset.issueState = st.key;
      pill.addEventListener('click', () => {
        const set = new Set(criteria.states || []);
        if (set.has(st.key)) set.delete(st.key);
        else set.add(st.key);
        criteria.states = ['open', 'closed'].filter(item => set.has(item));
        onIntakeDraftMutated({ immediatePreview: true });
      });
      statesRow.append(pill);
    }
    statesField.controls.append(statesRow);
    body.append(statesField.field);

    // Pipeline Step 3: Assignees (Searchable Combobox + facet counts, case-insensitive)
    const assigneesField = makePipelineField(
      3,
      '指定经办人',
      '命中以下任一 GitHub 账号即放行；留空表示不限经办人（将扩大自动接单范围）',
      '不区分大小写',
    );
    const assigneeClause = node('div', 'intake-clause-row');
    assigneeClause.append(node('span', 'intake-op-badge any', '命中任一'));
    const assigneeChips = node('div', 'intake-chips-box');
    const curAssignees = criteria.assigneesAny || [];
    if (!curAssignees.length) {
      assigneeChips.append(node('span', 'intake-chip-empty', '不限经办人（留空）'));
    } else {
      for (const val of curAssignees) {
        const chip = node('span', 'intake-chip include');
        chip.append(node('span', 'intake-chip-mark', '@'), node('span', 'mono', val));
        if (editable) {
          const del = node('button', 'intake-chip-x', '×');
          del.type = 'button';
          del.title = '移除 ' + val;
          del.addEventListener('click', () => {
            criteria.assigneesAny = curAssignees.filter(item => item !== val);
            onIntakeDraftMutated({ immediatePreview: true });
          });
          chip.append(del);
        }
        assigneeChips.append(chip);
      }
    }
    assigneeClause.append(assigneeChips);
    assigneesField.controls.append(assigneeClause);

    if (editable) {
      const comboBar = node('div', 'intake-combo-bar');
      const combo = createSearchableCombobox({
        facets: assigneeFacets,
        selectedValues: curAssignees,
        caseSensitive: false,
        placeholder: '搜索仓库经办人或输入 GitHub 账号后按回车添加…',
        focusKey: uid + ':assigneeCombo',
        initialQuery: uiState.assigneeQuery,
        onQueryChange: q => { uiState.assigneeQuery = q; },
        onCommitTokens: tokens => {
          const next = [...curAssignees];
          const lowerSet = new Set(next.map(item => item.toLowerCase()));
          let added = false;
          for (const token of tokens) {
            if (!lowerSet.has(token.toLowerCase())) {
              next.push(token);
              lowerSet.add(token.toLowerCase());
              added = true;
            }
          }
          if (added) {
            criteria.assigneesAny = next;
            onIntakeDraftMutated({ immediatePreview: true });
          }
          return added;
        },
        disabled: !editable,
      });
      const addBtn = node('button', 'tool-btn', '添加');
      addBtn.type = 'button';
      addBtn.addEventListener('mousedown', event => {
        if (event && typeof event.preventDefault === 'function') event.preventDefault();
      });
      addBtn.addEventListener('click', () => { combo.commitRaw(); });
      comboBar.append(combo.element, addBtn);
      assigneesField.controls.append(comboBar);
    }
    body.append(assigneesField.field);

    // Pipeline Step 4: Compact Property-Operator Label Filter + Unified Searchable Combobox
    const labelsField = makePipelineField(
      4,
      '标签筛选器',
      '按「必须全部包含 → 命中任一 → 排除」依次校验；已排除标签不会再作为包含项推荐',
      '区分大小写 · 短路求值',
    );
    const conflictLabels = new Set(
      [...(criteria.labelsAll || []), ...(criteria.labelsAny || [])].filter(l => (criteria.labelsNone || []).includes(l)),
    );
    const clauseList = node('div', 'intake-clause-list');
    const labelClauses = [
      { key: 'labelsAll', opText: '必须全部包含', opCls: 'all', rowCls: '', chipCls: 'include', mark: '+', empty: '无必含标签要求' },
      { key: 'labelsAny', opText: '命中任一即可', opCls: 'any', rowCls: '', chipCls: 'include', mark: '+', empty: '不限制任一标签' },
      { key: 'labelsNone', opText: '排除 · 即跳过', opCls: 'none', rowCls: 'exclude', chipCls: 'exclude', mark: '−', empty: '无排除标签' },
    ];
    for (const def of labelClauses) {
      const vals = criteria[def.key] || [];
      const row = node('div', 'intake-clause-row' + (def.rowCls ? ' ' + def.rowCls : ''));
      row.append(node('span', 'intake-op-badge ' + def.opCls, def.opText));
      const chipsWrap = node('div', 'intake-chips-box');
      if (!vals.length) {
        chipsWrap.append(node('span', 'intake-chip-empty', def.empty));
      } else {
        for (const val of vals) {
          const isConflict = conflictLabels.has(val);
          const chip = node('span', 'intake-chip ' + def.chipCls + (isConflict ? ' conflict' : ''));
          chip.append(node('span', 'intake-chip-mark', def.mark), node('span', 'mono', val));
          if (editable) {
            const del = node('button', 'intake-chip-x', '×');
            del.type = 'button';
            del.title = '移除 ' + val;
            del.addEventListener('click', () => {
              criteria[def.key] = vals.filter(item => item !== val);
              onIntakeDraftMutated({ immediatePreview: true });
            });
            chip.append(del);
          }
          chipsWrap.append(chip);
        }
      }
      row.append(chipsWrap);
      clauseList.append(row);
    }
    labelsField.controls.append(clauseList);

    if (editable) {
      const comboBar = node('div', 'intake-combo-bar');
      const opSelect = node('select', 'intake-op-select');
      opSelect.dataset.intakeFocus = uid + ':labelOp';
      for (const optDef of [
        { val: 'labelsAll', text: '必须全部包含' },
        { val: 'labelsAny', text: '命中任一即可' },
        { val: 'labelsNone', text: '排除（命中即跳过）' },
      ]) {
        const opt = node('option', '', optDef.text);
        opt.value = optDef.val;
        opSelect.append(opt);
      }
      opSelect.value = uiState.labelOp || 'labelsAll';
      opSelect.addEventListener('change', () => {
        uiState.labelOp = opSelect.value || 'labelsAll';
        renderIntakeRepoList();
      });

      const targetKey = uiState.labelOp || 'labelsAll';
      const isIncludeTarget = targetKey !== 'labelsNone';
      const targetValues = criteria[targetKey] || [];
      const blockedValues = isIncludeTarget ? (criteria.labelsNone || []) : [];

      const labelCombo = createSearchableCombobox({
        facets: labelFacets,
        selectedValues: targetValues,
        blockedValues,
        blockedReason: '已在排除中 · 不可设为包含',
        caseSensitive: true,
        placeholder: '搜索全部 ' + labelFacets.length + ' 个仓库标签或回车添加…',
        focusKey: uid + ':labelCombo',
        initialQuery: uiState.labelQuery,
        onQueryChange: q => { uiState.labelQuery = q; },
        onCommitTokens: tokens => {
          const cur = [...(criteria[targetKey] || [])];
          let added = false;
          for (const token of tokens) {
            if (!cur.includes(token)) {
              cur.push(token);
              added = true;
            }
          }
          if (added) {
            criteria[targetKey] = cur;
            onIntakeDraftMutated({ immediatePreview: true });
          }
          return added;
        },
        disabled: !editable,
      });

      const addLabelBtn = node('button', 'tool-btn', '添加');
      addLabelBtn.type = 'button';
      addLabelBtn.addEventListener('mousedown', event => {
        if (event && typeof event.preventDefault === 'function') event.preventDefault();
      });
      addLabelBtn.addEventListener('click', () => { labelCombo.commitRaw(); });
      comboBar.append(opSelect, labelCombo.element, addLabelBtn);
      labelsField.controls.append(comboBar);
    }
    body.append(labelsField.field);

    card.append(body);
    frag.append(card);
  });

  container.replaceChildren(frag);
}

function jumpToTypeMappingEditor() {
  if (!intakeDraftRepos.length) return;
  const targetRepo = intakeDraftRepos[0];
  const uiState = getRepoUiState(targetRepo);
  if (targetRepo.criteria.taskTypes === null) {
    targetRepo.criteria.taskTypes = uiState.lastTaskTypes.length ? [...uiState.lastTaskTypes] : ['bug'];
  }
  uiState.advancedOpen = true;
  renderIntakeRepoList();
  const uid = getIntakeRepoUid(targetRepo);
  const root = $('intake-repo-list');
  if (root && typeof root.querySelectorAll === 'function') {
    const panels = root.querySelectorAll('[data-mapping-disclosure]');
    for (const panel of panels) {
      if (panel?.dataset?.mappingDisclosure === uid) {
        if (typeof panel.scrollIntoView === 'function') {
          try { panel.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch {}
        }
        setClass(panel, 'highlight-pulse', true);
        if (typeof window.setTimeout === 'function') {
          window.setTimeout(() => setClass(panel, 'highlight-pulse', false), 1400);
        }
        break;
      }
    }
  }
}

function renderIntakePreview() {
  const container = $('intake-preview-body');
  if (!container) return;
  const frag = document.createDocumentFragment();
  const project = currentIntakeProject();
  const syncPill = $('intake-sync-pill');
  const syncTs = intakePreviewData?.lastSyncedAt ?? project?.lastSyncedAt ?? null;
  if (syncPill) {
    syncPill.hidden = false;
    syncPill.textContent = formatSyncTimeLabel(syncTs);
  }

  if (intakePreviewLoading && !intakePreviewData) {
    container.replaceChildren(node('div', 'empty-box', '正在测算本地命中情况…'));
    return;
  }
  if (intakePreviewError) {
    const errCard = node('div', 'intake-warn-item err', '预览校验未通过：' + intakePreviewError);
    container.replaceChildren(errCard);
    return;
  }
  const data = intakePreviewData;
  if (!data) {
    container.replaceChildren(node('div', 'empty-box', '暂无预览数据'));
    return;
  }

  // 1. Speculative Diff Plan Summary (vs currently saved rules)
  const diff = data.diff || {
    newlyMatchingCount: Number(data.wouldNewlyMatchCount || 0),
    noLongerMatchingCount: 0,
    trackedNoLongerMatchingCount: Number(data.trackedNoLongerMatchingCount || 0),
    reasonChangedCount: 0,
  };
  const trackedDrop = Number(data.trackedNoLongerMatchingCount ?? diff.trackedNoLongerMatchingCount ?? 0);
  const highRiskList = collectHighRiskReasons();

  const diffCard = node('div', 'intake-diff-card');
  const diffHead = node('div', 'intake-diff-head');
  diffHead.append(node('span', '', '相对当前已保存规则的变更摘要'));
  if (highRiskList.length && isIntakeDirty()) {
    diffHead.append(node('span', 'intake-dirty-pill', '触发高风险复核'));
  }
  const diffGrid = node('div', 'intake-diff-grid');

  const cellAdd = node('div', 'intake-diff-cell' + (diff.newlyMatchingCount > 0 ? ' add' : ''));
  cellAdd.append(
    node('span', 'intake-diff-num tnum', (diff.newlyMatchingCount > 0 ? '+' : '') + String(diff.newlyMatchingCount)),
    node('span', 'intake-diff-lbl', '新增命中'),
    node('span', 'intake-diff-sub', diff.newlyMatchingCount > 0 ? '保存后将入队接单' : '无新增入队工单'),
  );
  const cellDrop = node('div', 'intake-diff-cell' + (diff.noLongerMatchingCount > 0 || trackedDrop > 0 ? ' drop' : ''));
  cellDrop.append(
    node('span', 'intake-diff-num tnum', (diff.noLongerMatchingCount > 0 ? '-' : '') + String(diff.noLongerMatchingCount)),
    node('span', 'intake-diff-lbl', '不再命中新规则'),
    node('span', 'intake-diff-sub', trackedDrop > 0 ? '含 ' + trackedDrop + ' 条已跟踪 · 不撤回' : '无已跟踪重叠'),
  );
  const cellShift = node('div', 'intake-diff-cell');
  cellShift.append(
    node('span', 'intake-diff-num tnum', '⇄ ' + String(diff.reasonChangedCount || 0)),
    node('span', 'intake-diff-lbl', '过滤原因迁移'),
    node('span', 'intake-diff-sub', '仍被跳过但拦截步骤变化'),
  );
  diffGrid.append(cellAdd, cellDrop, cellShift);
  diffCard.append(diffHead, diffGrid);
  frag.append(diffCard);

  // 2. Warnings
  if (Array.isArray(data.warnings) && data.warnings.length) {
    const warnWrap = node('div', 'intake-warn-list');
    for (const msg of data.warnings) {
      warnWrap.append(node('div', 'intake-warn-item', '⚠ ' + msg));
    }
    frag.append(warnWrap);
  }

  // 3. 4 Vertical-Stack KPI Cards
  const grid = node('div', 'intake-kpi-grid');
  const newly = Number(data.wouldNewlyMatchCount || 0);
  const newlyCls = newly >= 10 ? 'danger' : newly > 0 ? 'warn' : 'safe';
  const kpis = [
    {
      label: '预计新增接单',
      badge: newly >= 10 ? '≥10 阈值' : '',
      value: newly,
      sub: newly >= 10 ? '达到高风险阈值，保存前需复核' : '原被过滤、按草稿规则将新接手',
      cls: newlyCls,
    },
    {
      label: '规则总命中',
      badge: '',
      value: Number(data.totalMatchingCount || 0),
      sub: '本地非 PR 工单共 ' + Number(data.totalObserved || 0) + ' 条',
      cls: '',
    },
    {
      label: '已跟踪工单',
      badge: '',
      value: Number(data.alreadyTracked || 0),
      sub: trackedDrop > 0
        ? '其中 ' + trackedDrop + ' 条不再命中草稿，仍继续跟踪'
        : '历史已接单，修改规则不受影响',
      cls: '',
    },
    {
      label: '仍被过滤跳过',
      badge: '',
      value: Number(data.filteredCount || 0),
      sub: '另自动跳过 PR ' + Number(data.pullRequestsSkipped || 0) + ' 条',
      cls: '',
    },
  ];
  for (const item of kpis) {
    const card = node('div', 'intake-kpi-card' + (item.cls ? ' ' + item.cls : ''));
    const lbl = node('div', 'intake-kpi-label');
    lbl.append(node('span', '', item.label));
    if (item.badge) lbl.append(node('span', 'tnum', item.badge));
    card.append(
      lbl,
      node('div', 'intake-kpi-value tnum', String(item.value)),
      node('div', 'intake-kpi-sub', item.sub),
    );
    grid.append(card);
  }
  frag.append(grid);

  // 4. Newly Matched Samples (Spaced Flex-Wrap Metadata)
  const sampleSection = node('div', 'intake-preview-section');
  const sampleHead = node('div', 'intake-preview-section-head');
  sampleHead.append(
    node('span', '', '预计新增接单样例'),
    node('span', 'tnum intake-pane-hint', newly > 0 ? '展示前 ' + Math.min(newly, (data.wouldNewlyMatchSamples || []).length) + ' / ' + newly + ' 条' : '0 条'),
  );
  sampleSection.append(sampleHead);

  const samples = data.wouldNewlyMatchSamples || [];
  if (!samples.length) {
    const emptySample = node('div', 'intake-reason-list');
    emptySample.append(node('span', 'intake-chip-empty', '按当前规则不会新增接手本地缓存中的未跟踪工单。'));
    sampleSection.append(emptySample);
  } else {
    const list = node('div', 'intake-sample-list');
    for (const s of samples) {
      const row = node('div', 'intake-sample-item');
      const top = node('div', 'intake-sample-top');
      const safe = safeHttpUrl(s.url);
      if (safe) {
        const a = node('a', 'id-chip', '#' + s.number);
        a.href = safe;
        a.target = '_blank';
        a.rel = 'noreferrer';
        top.append(a);
      } else {
        top.append(node('span', 'id-chip', '#' + s.number));
      }
      top.append(node('span', 'intake-sample-title', s.title));
      if (s.inferredType) {
        const tl = s.trustLevel || getTrustLevelForType(s.inferredType);
        top.append(node('span', 'intake-trust-tag ' + tl, s.inferredType + ' · ' + (TRUST_LEVEL_LABELS[tl] || '人工监督')));
      }
      const meta = node('div', 'intake-sample-meta');
      meta.append(node('span', 'mono', s.repository));
      meta.append(node('span', 'intake-meta-pill', s.state === 'open' ? 'open' : 'closed'));
      if (s.nativeType) meta.append(node('span', 'intake-meta-pill', '类型:' + s.nativeType));
      if (s.assignees && s.assignees.length) {
        for (const a of s.assignees.slice(0, 3)) {
          meta.append(node('span', 'intake-meta-pill', '@' + a));
        }
      }
      if (s.labels && s.labels.length) {
        for (const l of s.labels.slice(0, 4)) {
          meta.append(node('span', 'intake-meta-pill', l));
        }
      }
      row.append(top, meta);
      list.append(row);
    }
    sampleSection.append(list);
  }
  frag.append(sampleSection);

  // 5. Filtered Reasons Breakdown (Short-circuit vs Disjunctive Open + Drill-down + Jump to Mapping)
  const hasDisjunctive = Boolean(data.disjunctiveOpen && typeof data.disjunctiveOpen === 'object');
  const activeMode = intakeReasonMode === 'disj' && hasDisjunctive ? 'disj' : 'short';
  const activeReasonsObj = activeMode === 'disj' ? (data.disjunctiveOpen.reasons || {}) : (data.filteredReasons || {});
  const activeSamplesObj = activeMode === 'disj' ? (data.disjunctiveOpen.reasonSamples || {}) : (data.filteredReasonSamples || {});
  const reasons = Object.entries(activeReasonsObj);
  const denom = activeMode === 'disj'
    ? Math.max(1, Number(data.disjunctiveOpen?.openCount || 0))
    : Math.max(1, Number(data.filteredCount || 0));

  const reasonSec = node('div', 'intake-preview-section');
  const reasonHead = node('div', 'intake-preview-section-head');
  reasonHead.append(node('span', '', '过滤原因分布'));
  if (hasDisjunctive) {
    const modeTabs = node('div', 'intake-micro-tabs');
    const shortTab = node('button', 'intake-micro-tab' + (activeMode === 'short' ? ' active' : ''), '短路求值');
    shortTab.type = 'button';
    shortTab.addEventListener('click', () => { intakeReasonMode = 'short'; renderIntakePreview(); });
    const disjTab = node('button', 'intake-micro-tab' + (activeMode === 'disj' ? ' active' : ''), '排除已关闭独立计数');
    disjTab.type = 'button';
    disjTab.addEventListener('click', () => { intakeReasonMode = 'disj'; renderIntakePreview(); });
    modeTabs.append(shortTab, disjTab);
    reasonHead.append(modeTabs);
  }
  reasonSec.append(reasonHead);

  reasonSec.append(node(
    'div',
    'intake-pipeline-note',
    activeMode === 'disj'
      ? '已排除已关闭工单，展示剩余 ' + Number(data.disjunctiveOpen?.openCount || 0) + ' 条 Open 工单在各条件的独立拦截计数（单项可重叠）'
      : '短路求值顺序：①类型 → ②状态 → ③经办人 → ④必含标签 → ⑤任一标签 → ⑥排除标签（点击行查看样例）',
  ));

  if (reasons.length) {
    const reasonList = node('div', 'intake-reason-list');
    for (const [reason, count] of reasons) {
      const card = node('div', 'intake-reason-card');
      const expanded = intakeExpandedReasons.has(activeMode + ':' + reason);
      const pct = Math.min(100, Math.max(4, Math.round((Number(count) / denom) * 100)));
      const row = node('div', 'intake-reason-row');
      row.dataset.reasonKey = reason;

      const left = node('div', 'intake-reason-left');
      left.append(
        node('span', 'intake-reason-step tnum', FILTER_REASON_STEPS[reason] || '·'),
        node('span', 'intake-reason-name', FILTER_REASON_LABELS[reason] || reason),
      );

      const right = node('div', 'intake-reason-right');
      if (MAPPING_RELATED_REASONS.has(reason)) {
        const jumpBtn = node('button', 'intake-reason-jump', '展开映射 ↗');
        jumpBtn.type = 'button';
        jumpBtn.addEventListener('click', event => {
          stopProp(event);
          jumpToTypeMappingEditor();
        });
        right.append(jumpBtn);
      }
      const bar = node('span', 'intake-reason-bar');
      const fill = node('span', 'intake-reason-bar-fill' + (MAPPING_RELATED_REASONS.has(reason) ? ' warn' : ''));
      if (fill.style) fill.style.width = pct + '%';
      bar.append(fill);
      right.append(bar, node('strong', 'intake-reason-count tnum mono', count + ' 条'));

      const drillSamples = Array.isArray(activeSamplesObj[reason]) ? activeSamplesObj[reason] : [];
      if (drillSamples.length) {
        const toggleBtn = node('button', 'icon-btn icon-btn-text', expanded ? '▴' : '›');
        toggleBtn.type = 'button';
        toggleBtn.title = '查看该原因样例';
        toggleBtn.addEventListener('click', () => {
          const key = activeMode + ':' + reason;
          if (intakeExpandedReasons.has(key)) intakeExpandedReasons.delete(key);
          else intakeExpandedReasons.add(key);
          renderIntakePreview();
        });
        right.append(toggleBtn);
      }
      row.append(left, right);
      card.append(row);

      if (expanded && drillSamples.length) {
        const drill = node('div', 'intake-reason-drill');
        for (const ds of drillSamples.slice(0, 5)) {
          const dRow = node('div', 'intake-reason-drill-item');
          dRow.append(
            node('span', '', '#' + ds.number + ' ' + ds.title),
            node('span', 'intake-meta-pill', ds.labels && ds.labels.length ? ds.labels.slice(0, 2).join(', ') : ds.state),
          );
          drill.append(dRow);
        }
        card.append(drill);
      }
      reasonList.append(card);
    }
    reasonSec.append(reasonList);
  } else {
    reasonSec.append(node('span', 'intake-chip-empty', activeMode === 'disj' ? '所有 Open 工单均通过全部条件。' : '当前无被过滤工单。'));
  }
  frag.append(reasonSec);

  // 6. Single-Issue Policy Troubleshooter
  const tsSec = node('div', 'intake-preview-section');
  const tsHead = node('div', 'intake-preview-section-head');
  tsHead.append(
    node('span', '', '单工单逐项排障器'),
    node('span', 'intake-pane-hint', '输入单号定位未命中环节'),
  );
  const tsCard = node('div', 'intake-ts-card');
  const tsRow = node('div', 'intake-chip-input-row');
  const tsInput = node('input', 'intake-text-input mono');
  tsInput.type = 'text';
  tsInput.value = intakeTroubleshootQuery;
  tsInput.placeholder = '输入工单号（如 #418）排查为何未命中…';
  tsInput.dataset.troubleshootInput = '1';
  const triggerTs = () => {
    intakeTroubleshootQuery = String(tsInput.value || '').trim();
    void runIntakePreview();
  };
  tsInput.addEventListener('input', () => { intakeTroubleshootQuery = tsInput.value; });
  tsInput.addEventListener('keydown', event => {
    if (event && event.key === 'Enter') {
      if (typeof event.preventDefault === 'function') event.preventDefault();
      triggerTs();
    }
  });
  const tsBtn = node('button', 'tool-btn', '逐项排查');
  tsBtn.type = 'button';
  tsBtn.dataset.troubleshootSubmit = '1';
  tsBtn.addEventListener('click', triggerTs);
  tsRow.append(tsInput, tsBtn);
  tsCard.append(tsRow);

  const tsRes = data.troubleshoot;
  if (tsRes) {
    if (!tsRes.found) {
      tsCard.append(node('span', 'intake-chip-empty', '本地缓存中未找到匹配「' + tsRes.query + '」的工单。'));
    } else {
      const head = node('div', 'intake-ts-head');
      head.append(
        node('span', '', '#' + tsRes.issue.number + ' ' + tsRes.issue.title),
        node(
          'span',
          'intake-access-pill ' + (tsRes.matches ? 'ok' : 'warn'),
          tsRes.matches ? (tsRes.alreadyTracked ? '已命中 · 已跟踪' : '将命中新规则') : ('拦截：' + (FILTER_REASON_LABELS[tsRes.stoppedReason] || tsRes.stoppedReason)),
        ),
      );
      const stepsWrap = node('div', 'intake-ts-steps');
      for (const st of tsRes.steps || []) {
        const stRow = node('div', 'intake-ts-step ' + st.status);
        const icon = st.status === 'pass' ? '✓' : st.status === 'fail' ? '✕' : '○';
        const left = node('span', 'intake-ts-step-left');
        left.append(node('span', '', icon), node('span', '', (st.step > 0 ? st.step + '. ' : '') + st.label));
        stRow.append(left, node('span', 'intake-ts-step-detail', st.detail));
        stepsWrap.append(stRow);
      }
      tsCard.append(head, stepsWrap);
    }
  }
  tsSec.append(tsHead, tsCard);
  frag.append(tsSec);

  container.replaceChildren(frag);
}

function renderIntakeHeaderPills() {
  const accessPill = $('intake-access-pill');
  const dirtyPill = $('intake-dirty-pill');
  const dotIntake = $('intake-tab-dot-intake');
  const dotDelivery = $('intake-tab-dot-delivery');
  const dotNodes = $('intake-tab-dot-nodes');
  const editable = isIntakeEditable();
  const dirty = isIntakeDirty();
  if (accessPill) {
    setClass(accessPill, 'ok', Boolean((intakeConfigData || remoteNodesConfigData) && editable));
    setClass(accessPill, 'readonly', Boolean((intakeConfigData || remoteNodesConfigData) && !editable));
    accessPill.textContent = !(intakeConfigData || remoteNodesConfigData) ? '读取中' : editable ? '本机可编辑' : '仅查看（只读）';
  }
  if (dirtyPill) {
    dirtyPill.hidden = !(editable && dirty);
  }
  if (dotIntake) dotIntake.hidden = !(editable && isReposDirty());
  if (dotDelivery) dotDelivery.hidden = !(editable && isDeliveryDirty());
  if (dotNodes) dotNodes.hidden = !(editable && isRemoteNodesDirty());
}

function collectDeliveryValidationIssues(draft) {
  const issues = [];
  const d = draft || defaultDeliveryPolicy();
  const v = d.verification || {};
  const p = d.pr || {};

  const checkInt = (field, raw, min, max, label) => {
    const num = typeof raw === 'number' ? raw : Number(raw);
    if (raw === null || raw === undefined || raw === '' || !Number.isInteger(num) || num < min || num > max) {
      issues.push({ severity: 'error', field, message: label + '须为 ' + min + '～' + max + ' 之间的整数' });
    }
  };

  checkInt('batchSize', v.batchSize, 2, 10, '自动攒批单数');
  checkInt('maxWaitMinutes', v.maxWaitMinutes, 0, 1440, '最长等待时长');
  checkInt('maxIssuesPerPr', p.maxIssuesPerPr, 2, 10, '单 PR 最大 Issue 数');
  checkInt('maxFilesPerPr', p.maxFilesPerPr, 1, 200, '最大改动文件数');
  checkInt('maxLinesPerPr', p.maxLinesPerPr, 50, 10000, '最大变更行数');

  const urgent = Array.isArray(v.urgentLabels) ? v.urgentLabels : [];
  if (urgent.length > 32) {
    issues.push({ severity: 'error', field: 'urgentLabels', message: '紧急直通标签最多配置 32 个' });
  }
  const seenUrgent = new Set();
  for (const rawLabel of urgent) {
    const trimmed = String(rawLabel || '').trim();
    if (!trimmed || trimmed.length > 128) {
      issues.push({ severity: 'error', field: 'urgentLabels', message: '紧急直通标签不能为空且长度不能超过 128 字符' });
      break;
    }
    const lower = trimmed.toLowerCase();
    if (seenUrgent.has(lower)) {
      issues.push({ severity: 'error', field: 'urgentLabels', message: '紧急直通标签「' + trimmed + '」存在重复（不区分大小写）' });
      break;
    }
    seenUrgent.add(lower);
  }

  const openPrScope = p.openPrScope === 'authors' ? 'authors' : 'all';
  const openPrAuthors = Array.isArray(p.openPrAuthors) ? p.openPrAuthors : [];
  if (openPrAuthors.length > 32) {
    issues.push({ severity: 'error', field: 'openPrAuthors', message: 'PR 统计作者账号最多配置 32 个' });
  }
  const seenOpenAuthors = new Set();
  for (const rawAuthor of openPrAuthors) {
    const trimmed = String(rawAuthor || '').trim();
    if (!trimmed || trimmed.length > 128 || /\s/.test(trimmed)) {
      issues.push({ severity: 'error', field: 'openPrAuthors', message: 'PR 统计作者账号不能为空、不能包含空格且长度不超过 128 字符' });
      break;
    }
    const lower = trimmed.toLowerCase();
    if (seenOpenAuthors.has(lower)) {
      issues.push({ severity: 'error', field: 'openPrAuthors', message: 'PR 统计作者账号「' + trimmed + '」存在重复（不区分大小写）' });
      break;
    }
    seenOpenAuthors.add(lower);
  }
  if (openPrScope === 'authors' && openPrAuthors.length === 0) {
    issues.push({ severity: 'error', field: 'openPrAuthors', message: 'PR 上限统计口径选择「仅指定作者」时，请至少添加 1 个 GitHub 作者账号' });
  }

  const limits = Array.isArray(p.repoOpenPrLimits) ? p.repoOpenPrLimits : [];
  if (limits.length > 100) {
    issues.push({ severity: 'error', field: 'repoOpenPrLimits', message: '仓库 PR 并行配额上限最多配置 100 条' });
  }
  const seenQuotaRepos = new Set();
  for (let idx = 0; idx < limits.length; idx++) {
    const entry = limits[idx];
    const repo = String(entry?.repository || '').trim();
    if (!repo) {
      issues.push({ severity: 'error', field: 'quotaRepo:' + idx, message: '第 ' + (idx + 1) + ' 条仓库 PR 配额不能为空，请填写 owner/repo' });
    } else if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || repo.length > 512) {
      issues.push({ severity: 'error', field: 'quotaRepo:' + idx, message: '仓库 PR 配额「' + repo + '」格式无效，应为 owner/repo（例如 crysound/OpenTest）' });
    } else {
      const lower = repo.toLowerCase();
      if (seenQuotaRepos.has(lower)) {
        issues.push({ severity: 'error', field: 'quotaRepo:' + idx, message: '仓库 PR 配额「' + repo + '」重复配置，请移除重复项' });
      }
      seenQuotaRepos.add(lower);
    }
    const maxOpen = entry?.maxOpenPrs;
    const num = typeof maxOpen === 'number' ? maxOpen : Number(maxOpen);
    if (maxOpen === null || maxOpen === undefined || maxOpen === '' || !Number.isInteger(num) || num < 1 || num > 20) {
      issues.push({ severity: 'error', field: 'quotaLimit:' + idx, message: '仓库「' + (repo || ('第 ' + (idx + 1) + ' 行')) + '」的 PR 上限须为 1～20 之间的整数' });
    }
  }

  if (v.mode === 'batch' && Number(v.maxWaitMinutes) === 0) {
    issues.push({ severity: 'warn', field: 'maxWaitMinutes', message: '最长等待时长为 0 分钟：仅按满单数量触发合批，少量遗留单不会按超时自动发车（可随时在队列手动发车）。' });
  }
  if (v.mode === 'manual') {
    issues.push({ severity: 'warn', field: 'mode', message: '当前为「仅手动触发」：除命中紧急直通标签外，均需在待合批队列中点击「立即合批发车」。' });
  }
  if (p.mode === 'hybrid_on_quota' && limits.length === 0) {
    issues.push({ severity: 'warn', field: 'repoOpenPrLimits', message: '已选「配额紧张混用」但尚未配置任何仓库开放 PR 上限，建议添加仓库配额。' });
  }
  return issues;
}

function validateDeliveryDraftLocally() {
  const err = collectDeliveryValidationIssues(intakeDraftDelivery).find(item => item.severity === 'error');
  return err ? err.message : null;
}

function validateRemoteNodesDraftLocally() {
  if (!remoteNodesConfigData?.configured) return null;
  const localLimit = parseConcurrencyLimitValue(remoteNodesDraft.localMaxConcurrentWorkers);
  if (!localLimit.ok) {
    return '本机最大并发 Worker 数必须为 1–64 之间的整数（留空表示不限）';
  }
  const host = String(remoteNodesDraft.mcpPublicHost || '').trim();
  const nodes = Array.isArray(remoteNodesDraft.nodes) ? remoteNodesDraft.nodes : [];
  if (nodes.length > 0 && !host) {
    return '已配置远端执行节点时，必须填写本机局域网回调 IP';
  }
  if (host && (host === '0.0.0.0' || host === '::' || host === '[::]' || /\s/.test(host))) {
    return '本机局域网回调 IP 不能填写通配地址（0.0.0.0 / ::）或包含空格';
  }
  const seenNames = new Set();
  for (let i = 0; i < nodes.length; i++) {
    const item = nodes[i];
    const name = String(item.name || '').trim();
    if (!name) return '第 ' + (i + 1) + ' 个远端节点名称不能为空';
    if (name === 'local') return '节点名称不能使用保留字 local';
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(name)) {
      return '远端节点名称「' + name + '」仅允许小写字母、数字、点、下划线或连字符';
    }
    if (seenNames.has(name)) return '远端节点名称「' + name + '」重复';
    seenNames.add(name);
    const nodeLimit = parseConcurrencyLimitValue(item.maxConcurrentWorkers);
    if (!nodeLimit.ok) {
      return '节点「' + name + '」的最大并发 Worker 数必须为 1–64 之间的整数（留空表示不限）';
    }
    const sshTarget = String(item.sshTarget || '').trim();
    if (!sshTarget) return '节点「' + name + '」的 SSH 目标不能为空';
    if (sshTarget.startsWith('-')) return '节点「' + name + '」的 SSH 目标不能以 - 开头';
    const overrideHost = String(item.host || '').trim();
    if (overrideHost && (overrideHost.startsWith('-') || /\s/.test(overrideHost))) {
      return '节点「' + name + '」的远端 IP / 主机格式无效';
    }
    for (const [label, pathVal] of [
      ['远端主目录', item.remoteHome],
      ['远端数据目录', item.remoteDataDir],
      ['远端技能路径', item.remoteSkillPath],
    ]) {
      const trimmed = String(pathVal || '').trim();
      if (trimmed && !trimmed.startsWith('/')) {
        return '节点「' + name + '」的' + label + '必须是 POSIX 绝对路径（以 / 开头）';
      }
    }
    for (const [projId, projDir] of Object.entries(item.projectDirectories || {})) {
      const trimmed = String(projDir || '').trim();
      if (trimmed && !trimmed.startsWith('/')) {
        return '节点「' + name + '」的项目 ' + projId + ' 远端目录必须以 / 开头';
      }
    }
  }
  return null;
}

function validateAllDraftsLocally() {
  const reposErr = validateDraftLocally();
  const deliveryErr = validateDeliveryDraftLocally();
  const nodesErr = validateRemoteNodesDraftLocally();
  if (intakeActiveTab === 'nodes') return nodesErr || reposErr || deliveryErr;
  if (intakeActiveTab === 'delivery') return deliveryErr || reposErr || nodesErr;
  return reposErr || deliveryErr || nodesErr;
}

function captureDeliveryFocusState() {
  const active = document.activeElement;
  if (!active || !active.dataset || !active.dataset.deliveryFocus) return null;
  return {
    key: active.dataset.deliveryFocus,
    start: typeof active.selectionStart === 'number' ? active.selectionStart : null,
    end: typeof active.selectionEnd === 'number' ? active.selectionEnd : null,
  };
}

function restoreDeliveryFocusState(saved) {
  if (!saved || !saved.key) return;
  const root = $('intake-delivery-editor');
  if (!root || typeof root.querySelectorAll !== 'function') return;
  const candidates = root.querySelectorAll('[data-delivery-focus]');
  for (const el of candidates) {
    if (el?.dataset?.deliveryFocus === saved.key) {
      if (typeof el.focus === 'function') el.focus();
      if (saved.start !== null && typeof el.setSelectionRange === 'function') {
        try { el.setSelectionRange(saved.start, saved.end ?? saved.start); } catch {}
      }
      return;
    }
  }
}

function onDeliveryDraftMutated(options) {
  const rerenderEditor = options?.rerenderEditor !== false;
  const focusState = rerenderEditor ? captureDeliveryFocusState() : null;
  setIntakeBanner(!isIntakeEditable() && intakeConfigData?.readonlyReason ? 'warn' : null, !isIntakeEditable() ? intakeConfigData?.readonlyReason : '');
  if (rerenderEditor) {
    renderDeliveryPolicyEditor();
    restoreDeliveryFocusState(focusState);
  }
  renderIntakeHeaderPills();
  renderDeliveryPolicyPreview();
  renderIntakeFooter();
}

function createDeliverySegmented(options, selectedValue, disabled, dataAttrName, onSelect) {
  const wrap = node('div', 'intake-segmented');
  for (const opt of options) {
    const active = selectedValue === opt.value;
    const btn = node('button', 'intake-seg-btn' + (active ? ' active' : ''), opt.label);
    btn.type = 'button';
    btn.disabled = Boolean(disabled);
    btn.dataset[dataAttrName] = opt.value;
    if (typeof btn.setAttribute === 'function') btn.setAttribute('aria-pressed', String(active));
    btn.addEventListener('click', () => {
      if (!disabled && selectedValue !== opt.value) onSelect(opt.value);
    });
    wrap.append(btn);
  }
  return wrap;
}

function renderDeliveryPolicyEditor() {
  const container = $('intake-delivery-editor');
  if (!container) return;
  deliveryPendingCommitters = [];
  const project = currentIntakeProject();
  const editable = isIntakeEditable() && !intakeSaving;

  if (intakeConfigLoading && !intakeConfigData) {
    container.replaceChildren(node('div', 'empty-box', '正在加载交付策略…'));
    return;
  }
  if (!project) {
    container.replaceChildren(node('div', 'empty-box', '当前未找到可配置的托管项目'));
    return;
  }

  const d = intakeDraftDelivery;
  const v = d.verification;
  const p = d.pr;
  const validationErrors = new Set(
    collectDeliveryValidationIssues(d).filter(item => item.severity === 'error').map(item => item.field),
  );
  const frag = document.createDocumentFragment();

  // Card 1: Verification Policy
  const verCard = node('section', 'delivery-policy-card');
  const verHead = node('div', 'delivery-card-head');
  verHead.append(
    node('span', 'delivery-card-title', '真机验收策略'),
    node('span', 'delivery-card-sub', '控制开发完工后如何调度实机测试'),
  );
  verCard.append(verHead);

  // Verification Mode
  const modeField = node('div', 'delivery-field');
  modeField.append(node('span', 'delivery-field-label', '验收模式'));
  modeField.append(createDeliverySegmented(
    [
      { value: 'batch', label: '批量合批验收' },
      { value: 'per_issue', label: '逐单即时验收' },
      { value: 'manual', label: '仅手动触发' },
    ],
    v.mode,
    !editable,
    'deliveryVerMode',
    nextMode => {
      v.mode = nextMode;
      onDeliveryDraftMutated({ rerenderEditor: true });
    },
  ));
  verCard.append(modeField);

  // batchSize + maxWaitMinutes
  const verNumRow = node('div', 'delivery-field-row-2');

  const batchField = node('div', 'delivery-field');
  batchField.append(node('label', 'delivery-field-label', '自动攒批单数'));
  const batchWrap = node('div', 'delivery-input-wrap');
  const batchInput = node('input', 'delivery-num-input tnum' + (validationErrors.has('batchSize') ? ' invalid' : ''));
  batchInput.type = 'number';
  batchInput.min = '2';
  batchInput.max = '10';
  batchInput.step = '1';
  batchInput.value = v.batchSize === null || v.batchSize === undefined ? '' : String(v.batchSize);
  batchInput.disabled = !editable;
  batchInput.dataset.deliveryField = 'batchSize';
  batchInput.dataset.deliveryFocus = 'batchSize';
  batchInput.addEventListener('input', () => {
    const raw = String(batchInput.value || '').trim();
    v.batchSize = raw === '' ? null : Number(raw);
    const invalid = collectDeliveryValidationIssues(d).some(item => item.severity === 'error' && item.field === 'batchSize');
    setClass(batchInput, 'invalid', invalid);
    onDeliveryDraftMutated({ rerenderEditor: false });
  });
  batchWrap.append(batchInput, node('span', 'delivery-unit', '单'));
  batchField.append(batchWrap, node('span', 'delivery-field-hint', '范围 2～10 单（非加急单达到此数量立即合批）'));
  verNumRow.append(batchField);

  const waitField = node('div', 'delivery-field');
  waitField.append(node('label', 'delivery-field-label', '最长等待时长'));
  const waitWrap = node('div', 'delivery-input-wrap');
  const waitInput = node('input', 'delivery-num-input tnum' + (validationErrors.has('maxWaitMinutes') ? ' invalid' : ''));
  waitInput.type = 'number';
  waitInput.min = '0';
  waitInput.max = '1440';
  waitInput.step = '1';
  waitInput.value = v.maxWaitMinutes === null || v.maxWaitMinutes === undefined ? '' : String(v.maxWaitMinutes);
  waitInput.disabled = !editable;
  waitInput.dataset.deliveryField = 'maxWaitMinutes';
  waitInput.dataset.deliveryFocus = 'maxWaitMinutes';
  waitInput.addEventListener('input', () => {
    const raw = String(waitInput.value || '').trim();
    v.maxWaitMinutes = raw === '' ? null : Number(raw);
    const invalid = collectDeliveryValidationIssues(d).some(item => item.severity === 'error' && item.field === 'maxWaitMinutes');
    setClass(waitInput, 'invalid', invalid);
    onDeliveryDraftMutated({ rerenderEditor: false });
  });
  waitWrap.append(waitInput, node('span', 'delivery-unit', '分钟'));
  waitField.append(waitWrap, node('span', 'delivery-field-hint', '0 = 仅按满单触发（0～1440）'));
  verNumRow.append(waitField);

  verCard.append(verNumRow);

  // Target Preference
  const targetField = node('div', 'delivery-field');
  targetField.append(node('span', 'delivery-field-label', '验收节点偏好'));
  targetField.append(createDeliverySegmented(
    [
      { value: 'auto', label: '自动择优' },
      { value: 'remote_only', label: '仅远端' },
      { value: 'allow_local', label: '允许本机' },
    ],
    v.targetPreference,
    !editable,
    'deliveryTarget',
    nextTarget => {
      v.targetPreference = nextTarget;
      onDeliveryDraftMutated({ rerenderEditor: true });
    },
  ));
  verCard.append(targetField);

  // Urgent Labels
  const urgentField = node('div', 'delivery-field');
  urgentField.append(
    node('span', 'delivery-field-label', '紧急单直通标签'),
    node('span', 'delivery-field-hint', '命中任一标签（不区分大小写）将跳过攒批等待，直接单条快车道验收与发 PR'),
  );
  const chipsWrap = node('div', 'intake-chips-box');
  if (!v.urgentLabels.length) {
    chipsWrap.append(node('span', 'intake-chip-empty', '未配置紧急直通标签'));
  } else {
    for (const label of v.urgentLabels) {
      const chip = node('span', 'intake-chip include');
      chip.append(node('span', 'intake-chip-mark', '!'), node('span', 'mono', label));
      if (editable) {
        const rmBtn = node('button', 'intake-chip-x', '×');
        rmBtn.type = 'button';
        rmBtn.title = '移除标签 ' + label;
        rmBtn.dataset.deliveryRemoveUrgent = label;
        rmBtn.addEventListener('click', () => {
          v.urgentLabels = v.urgentLabels.filter(item => item !== label);
          onDeliveryDraftMutated({ rerenderEditor: true });
        });
        chip.append(rmBtn);
      }
      chipsWrap.append(chip);
    }
  }
  urgentField.append(chipsWrap);

  if (editable) {
    const addRow = node('div', 'intake-chip-input-row');
    const urgentInput = node('input', 'intake-text-input mono');
    urgentInput.type = 'text';
    urgentInput.placeholder = '输入标签名（如 P0、urgent）后按回车添加…';
    urgentInput.dataset.deliveryFocus = 'urgentInput';
    const commitUrgent = () => {
      const tokens = splitInputTokens(urgentInput.value);
      if (!tokens.length) return false;
      const lowerSet = new Set(v.urgentLabels.map(item => item.toLowerCase()));
      let added = false;
      let skippedDup = false;
      for (const token of tokens) {
        if (v.urgentLabels.length >= 32) break;
        if (lowerSet.has(token.toLowerCase())) {
          skippedDup = true;
          continue;
        }
        v.urgentLabels.push(token);
        lowerSet.add(token.toLowerCase());
        added = true;
      }
      urgentInput.value = '';
      if (added) {
        onDeliveryDraftMutated({ rerenderEditor: true });
        return true;
      }
      if (skippedDup) showToast('该紧急标签已存在（忽略大小写去重）');
      return false;
    };
    deliveryPendingCommitters.push(commitUrgent);
    urgentInput.addEventListener('keydown', event => {
      if (event && event.key === 'Enter') {
        if (typeof event.preventDefault === 'function') event.preventDefault();
        commitUrgent();
      }
    });
    const addBtn = node('button', 'tool-btn', '添加');
    addBtn.type = 'button';
    addBtn.dataset.deliveryAddUrgent = '1';
    addBtn.addEventListener('mousedown', event => {
      if (event && typeof event.preventDefault === 'function') event.preventDefault();
    });
    addBtn.addEventListener('click', () => { commitUrgent(); });
    addRow.append(urgentInput, addBtn);
    urgentField.append(addRow);
  }
  verCard.append(urgentField);

  // Switch: allowInvestigationRealDevice
  const invSwitch = node('label', 'delivery-switch-row');
  const invCheck = node('input', '');
  invCheck.type = 'checkbox';
  invCheck.checked = Boolean(v.allowInvestigationRealDevice);
  invCheck.disabled = !editable;
  invCheck.dataset.deliveryField = 'allowInvestigationRealDevice';
  invCheck.addEventListener('change', () => {
    v.allowInvestigationRealDevice = Boolean(invCheck.checked);
    onDeliveryDraftMutated({ rerenderEditor: false });
  });
  const invText = node('div', 'delivery-switch-text');
  invText.append(
    node('span', 'delivery-field-label', '允许纯 UI/硬件排查期单起实机定因'),
    node('span', 'delivery-field-hint', '关闭后将把所有实机启动延后至验收阶段，排查阶段仅做代码与单测定位'),
  );
  invSwitch.append(invCheck, invText);
  verCard.append(invSwitch);

  frag.append(verCard);

  // Card 2: PR Batch Delivery Policy
  const prCard = node('section', 'delivery-policy-card');
  const prHead = node('div', 'delivery-card-head');
  prHead.append(
    node('span', 'delivery-card-title', '批量 PR 合并策略'),
    node('span', 'delivery-card-sub', '控制合单拆单与各仓库开放 PR 配额'),
  );
  prCard.append(prHead);

  // PR Mode
  const prModeField = node('div', 'delivery-field');
  prModeField.append(node('span', 'delivery-field-label', 'PR 模式'));
  prModeField.append(createDeliverySegmented(
    [
      { value: 'batch', label: '常驻批量 PR' },
      { value: 'hybrid_on_quota', label: '配额紧张混用' },
      { value: 'per_issue', label: '单单独立 PR' },
    ],
    p.mode,
    !editable,
    'deliveryPrMode',
    nextMode => {
      p.mode = nextMode;
      onDeliveryDraftMutated({ rerenderEditor: true });
    },
  ));
  prCard.append(prModeField);

  // 3-col PR size guardrails
  const guardField = node('div', 'delivery-field');
  guardField.append(node('span', 'delivery-field-label', '单批规模护栏'));
  const guardRow = node('div', 'delivery-field-row-3');

  const guardDefs = [
    { key: 'maxIssuesPerPr', label: '单 PR 最大 Issue 数', min: 2, max: 10, unit: '单' },
    { key: 'maxFilesPerPr', label: '最大改动文件数', min: 1, max: 200, unit: '个' },
    { key: 'maxLinesPerPr', label: '最大变更行数', min: 50, max: 10000, unit: '行' },
  ];
  for (const def of guardDefs) {
    const col = node('div', 'delivery-field');
    col.append(node('label', 'delivery-field-hint', def.label + '（' + def.min + '～' + def.max + '）'));
    const wrap = node('div', 'delivery-input-wrap');
    const input = node('input', 'delivery-num-input tnum' + (validationErrors.has(def.key) ? ' invalid' : ''));
    input.type = 'number';
    input.min = String(def.min);
    input.max = String(def.max);
    input.step = '1';
    input.value = p[def.key] === null || p[def.key] === undefined ? '' : String(p[def.key]);
    input.disabled = !editable;
    input.dataset.deliveryField = def.key;
    input.dataset.deliveryFocus = def.key;
    input.addEventListener('input', () => {
      const raw = String(input.value || '').trim();
      p[def.key] = raw === '' ? null : Number(raw);
      const invalid = collectDeliveryValidationIssues(d).some(item => item.severity === 'error' && item.field === def.key);
      setClass(input, 'invalid', invalid);
      onDeliveryDraftMutated({ rerenderEditor: false });
    });
    wrap.append(input, node('span', 'delivery-unit', def.unit));
    col.append(wrap);
    guardRow.append(col);
  }
  guardField.append(guardRow);
  prCard.append(guardField);

  // Switch: splitCrossRepoIssues
  const crossSwitch = node('label', 'delivery-switch-row');
  const crossCheck = node('input', '');
  crossCheck.type = 'checkbox';
  crossCheck.checked = Boolean(p.splitCrossRepoIssues);
  crossCheck.disabled = !editable;
  crossCheck.dataset.deliveryField = 'splitCrossRepoIssues';
  crossCheck.addEventListener('change', () => {
    p.splitCrossRepoIssues = Boolean(crossCheck.checked);
    onDeliveryDraftMutated({ rerenderEditor: false });
  });
  const crossText = node('div', 'delivery-switch-text');
  crossText.append(
    node('span', 'delivery-field-label', '跨仓库联动单自动拆出独立双仓 PR'),
    node('span', 'delivery-field-hint', '按仓库分别合并提交 PR 并互相交叉引用，避免单批跨仓强绑定'),
  );
  crossSwitch.append(crossCheck, crossText);
  prCard.append(crossSwitch);

  // Open PR Quota Counting Scope & Draft Filter
  const scopeField = node('div', 'delivery-field');
  scopeField.append(
    node('span', 'delivery-field-label', 'PR 上限统计口径'),
    node('span', 'delivery-field-hint', '控制「仓库 PR 并行配额上限」统计哪些人的 Open PR，避免同事 PR 误拦自己发车'),
  );
  scopeField.append(createDeliverySegmented(
    [
      { value: 'authors', label: '仅指定作者' },
      { value: 'all', label: '全仓所有人' },
    ],
    p.openPrScope === 'authors' ? 'authors' : 'all',
    !editable,
    'deliveryOpenPrScope',
    nextScope => {
      p.openPrScope = nextScope;
      onDeliveryDraftMutated({ rerenderEditor: true });
    },
  ));
  prCard.append(scopeField);

  if (p.openPrScope === 'authors') {
    const authorsField = node('div', 'delivery-field');
    authorsField.append(
      node('span', 'delivery-field-label', '计入配额的 GitHub 作者账号'),
      node('span', 'delivery-field-hint', '仅统计以下作者提交的开放 PR（不区分大小写），其他同事提交的 PR 不占用配额'),
    );
    const authorChipsWrap = node('div', 'intake-chips-box' + (validationErrors.has('openPrAuthors') ? ' invalid' : ''));
    if (!Array.isArray(p.openPrAuthors)) p.openPrAuthors = [];
    if (!p.openPrAuthors.length) {
      authorChipsWrap.append(node('span', 'intake-chip-empty', '请至少添加 1 个 GitHub 作者账号（如 yangdekun2026）'));
    } else {
      for (const author of p.openPrAuthors) {
        const chip = node('span', 'intake-chip mono');
        chip.append(node('span', '', author));
        if (editable) {
          const rmBtn = node('button', 'intake-chip-x', '×');
          rmBtn.type = 'button';
          rmBtn.title = '移除作者 ' + author;
          rmBtn.dataset.deliveryRemoveOpenAuthor = author;
          rmBtn.addEventListener('click', () => {
            p.openPrAuthors = p.openPrAuthors.filter(item => item !== author);
            onDeliveryDraftMutated({ rerenderEditor: true });
          });
          chip.append(rmBtn);
        }
        authorChipsWrap.append(chip);
      }
    }
    authorsField.append(authorChipsWrap);

    if (editable) {
      const authorAddRow = node('div', 'intake-chip-input-row');
      const authorInput = node('input', 'intake-text-input mono');
      authorInput.type = 'text';
      authorInput.placeholder = '输入 GitHub 用户名（如 yangdekun2026）后按回车添加…';
      authorInput.dataset.deliveryFocus = 'openPrAuthorInput';
      const commitOpenAuthors = () => {
        const tokens = splitInputTokens(authorInput.value);
        if (!tokens.length) return false;
        const lowerSet = new Set(p.openPrAuthors.map(item => item.toLowerCase()));
        let added = false;
        let skippedDup = false;
        for (const token of tokens) {
          if (p.openPrAuthors.length >= 32) break;
          if (lowerSet.has(token.toLowerCase())) {
            skippedDup = true;
            continue;
          }
          p.openPrAuthors.push(token);
          lowerSet.add(token.toLowerCase());
          added = true;
        }
        authorInput.value = '';
        if (added) {
          onDeliveryDraftMutated({ rerenderEditor: true });
          return true;
        }
        if (skippedDup) showToast('该作者账号已存在（忽略大小写去重）');
        return false;
      };
      deliveryPendingCommitters.push(commitOpenAuthors);
      authorInput.addEventListener('keydown', event => {
        if (event && event.key === 'Enter') {
          if (typeof event.preventDefault === 'function') event.preventDefault();
          commitOpenAuthors();
        }
      });
      const addAuthorBtn = node('button', 'tool-btn', '添加');
      addAuthorBtn.type = 'button';
      addAuthorBtn.dataset.deliveryAddOpenAuthor = '1';
      addAuthorBtn.addEventListener('mousedown', event => {
        if (event && typeof event.preventDefault === 'function') event.preventDefault();
      });
      addAuthorBtn.addEventListener('click', () => { commitOpenAuthors(); });
      authorAddRow.append(authorInput, addAuthorBtn);
      authorsField.append(authorAddRow);
    }
    prCard.append(authorsField);
  }

  const draftSwitch = node('label', 'delivery-switch-row');
  const draftCheck = node('input', '');
  draftCheck.type = 'checkbox';
  draftCheck.checked = p.excludeDraftPrs !== false;
  draftCheck.disabled = !editable;
  draftCheck.dataset.deliveryField = 'excludeDraftPrs';
  draftCheck.addEventListener('change', () => {
    p.excludeDraftPrs = Boolean(draftCheck.checked);
    onDeliveryDraftMutated({ rerenderEditor: false });
  });
  const draftText = node('div', 'delivery-switch-text');
  draftText.append(
    node('span', 'delivery-field-label', '排除草稿（Draft）PR'),
    node('span', 'delivery-field-hint', '开启后草稿状态的 PR 不计入仓库并发 PR 配额上限'),
  );
  draftSwitch.append(draftCheck, draftText);
  prCard.append(draftSwitch);

  // Repo Open PR Limits
  const quotaField = node('div', 'delivery-field');
  const quotaBar = node('div', 'intake-pane-bar');
  const quotaHead = node('div', 'delivery-field');
  quotaHead.append(
    node('span', 'delivery-field-label', '仓库 PR 并行配额上限'),
    node('span', 'delivery-field-hint', '限制单仓库同时处于 Open 状态的 PR 数量（1～20）'),
  );
  const addQuotaBtn = node('button', 'tool-btn', '+ 添加仓库配额');
  addQuotaBtn.type = 'button';
  addQuotaBtn.id = 'delivery-add-quota-btn';
  addQuotaBtn.disabled = !editable || p.repoOpenPrLimits.length >= 100;
  addQuotaBtn.addEventListener('click', () => {
    if (!editable) return;
    p.repoOpenPrLimits.push({ repository: '', maxOpenPrs: 2 });
    onDeliveryDraftMutated({ rerenderEditor: true });
  });
  quotaBar.append(quotaHead, addQuotaBtn);
  quotaField.append(quotaBar);

  const datalist = node('datalist', '');
  datalist.id = 'delivery-repo-suggestions';
  const repoSet = new Set([
    ...intakeDraftRepos.map(item => String(item?.name || '').trim()).filter(Boolean),
    ...((project.suggestions?.repositories || []).map(item => String(item || '').trim()).filter(Boolean)),
  ]);
  for (const rName of repoSet) {
    const opt = node('option', '');
    opt.value = rName;
    datalist.append(opt);
  }
  quotaField.append(datalist);

  const quotaList = node('div', 'delivery-quota-list');
  if (!p.repoOpenPrLimits.length) {
    quotaList.append(node('span', 'intake-chip-empty', '暂未设置仓库开放 PR 配额上限'));
  } else {
    p.repoOpenPrLimits.forEach((entry, idx) => {
      const row = node('div', 'delivery-quota-row');
      const repoInput = node('input', 'intake-text-input mono' + (validationErrors.has('quotaRepo:' + idx) ? ' invalid' : ''));
      repoInput.type = 'text';
      repoInput.placeholder = 'owner/repo';
      repoInput.value = entry.repository || '';
      repoInput.disabled = !editable;
      repoInput.dataset.deliveryRepoIdx = String(idx);
      repoInput.dataset.deliveryFocus = 'quotaRepo:' + idx;
      if (typeof repoInput.setAttribute === 'function') {
        repoInput.setAttribute('list', 'delivery-repo-suggestions');
      }
      repoInput.addEventListener('input', () => {
        entry.repository = repoInput.value;
        const invalid = collectDeliveryValidationIssues(d).some(item => item.severity === 'error' && item.field === 'quotaRepo:' + idx);
        setClass(repoInput, 'invalid', invalid);
        onDeliveryDraftMutated({ rerenderEditor: false });
      });

      const limitWrap = node('div', 'delivery-input-wrap');
      const limitInput = node('input', 'delivery-num-input tnum' + (validationErrors.has('quotaLimit:' + idx) ? ' invalid' : ''));
      limitInput.type = 'number';
      limitInput.min = '1';
      limitInput.max = '20';
      limitInput.step = '1';
      limitInput.value = entry.maxOpenPrs === null || entry.maxOpenPrs === undefined ? '' : String(entry.maxOpenPrs);
      limitInput.disabled = !editable;
      limitInput.dataset.deliveryLimitIdx = String(idx);
      limitInput.dataset.deliveryFocus = 'quotaLimit:' + idx;
      limitInput.addEventListener('input', () => {
        const raw = String(limitInput.value || '').trim();
        entry.maxOpenPrs = raw === '' ? null : Number(raw);
        const invalid = collectDeliveryValidationIssues(d).some(item => item.severity === 'error' && item.field === 'quotaLimit:' + idx);
        setClass(limitInput, 'invalid', invalid);
        onDeliveryDraftMutated({ rerenderEditor: false });
      });
      limitWrap.append(limitInput, node('span', 'delivery-unit', 'PR'));

      const rmBtn = node('button', 'intake-del-btn', '移除');
      rmBtn.type = 'button';
      rmBtn.disabled = !editable;
      rmBtn.dataset.deliveryRemoveQuota = String(idx);
      rmBtn.addEventListener('click', () => {
        p.repoOpenPrLimits.splice(idx, 1);
        onDeliveryDraftMutated({ rerenderEditor: true });
      });

      row.append(repoInput, limitWrap, rmBtn);
      quotaList.append(row);
    });
  }
  quotaField.append(quotaList);
  prCard.append(quotaField);

  frag.append(prCard);
  container.replaceChildren(frag);
}

function collectDeliveryDiffs(saved, draft) {
  const diffs = [];
  const sv = saved?.verification || {};
  const dv = draft?.verification || {};
  const sp = saved?.pr || {};
  const dp = draft?.pr || {};

  if (sv.mode !== dv.mode) {
    diffs.push({ label: '验收模式', before: VERIFICATION_MODE_LABELS[sv.mode] || sv.mode, after: VERIFICATION_MODE_LABELS[dv.mode] || dv.mode });
  }
  if (sv.batchSize !== dv.batchSize) {
    diffs.push({ label: '自动攒批单数', before: String(sv.batchSize) + ' 单', after: String(dv.batchSize ?? '空') + ' 单' });
  }
  if (sv.maxWaitMinutes !== dv.maxWaitMinutes) {
    diffs.push({ label: '最长等待时长', before: String(sv.maxWaitMinutes) + ' 分钟', after: String(dv.maxWaitMinutes ?? '空') + ' 分钟' });
  }
  if (sv.targetPreference !== dv.targetPreference) {
    diffs.push({ label: '验收节点偏好', before: VERIFICATION_TARGET_LABELS[sv.targetPreference] || sv.targetPreference, after: VERIFICATION_TARGET_LABELS[dv.targetPreference] || dv.targetPreference });
  }
  if (JSON.stringify(sv.urgentLabels) !== JSON.stringify(dv.urgentLabels)) {
    diffs.push({ label: '紧急直通标签', before: (sv.urgentLabels || []).join(', ') || '无', after: (dv.urgentLabels || []).join(', ') || '无' });
  }
  if (Boolean(sv.allowInvestigationRealDevice) !== Boolean(dv.allowInvestigationRealDevice)) {
    diffs.push({ label: '排查期起实机', before: sv.allowInvestigationRealDevice ? '允许' : '关闭', after: dv.allowInvestigationRealDevice ? '允许' : '关闭' });
  }
  if (sp.mode !== dp.mode) {
    diffs.push({ label: 'PR 模式', before: PR_MODE_LABELS[sp.mode] || sp.mode, after: PR_MODE_LABELS[dp.mode] || dp.mode });
  }
  if (sp.maxIssuesPerPr !== dp.maxIssuesPerPr || sp.maxFilesPerPr !== dp.maxFilesPerPr || sp.maxLinesPerPr !== dp.maxLinesPerPr) {
    diffs.push({
      label: '单 PR 规模护栏',
      before: sp.maxIssuesPerPr + '单/' + sp.maxFilesPerPr + '文件/' + sp.maxLinesPerPr + '行',
      after: (dp.maxIssuesPerPr ?? '?') + '单/' + (dp.maxFilesPerPr ?? '?') + '文件/' + (dp.maxLinesPerPr ?? '?') + '行',
    });
  }
  if (Boolean(sp.splitCrossRepoIssues) !== Boolean(dp.splitCrossRepoIssues)) {
    diffs.push({ label: '跨仓自动拆 PR', before: sp.splitCrossRepoIssues ? '开启' : '关闭', after: dp.splitCrossRepoIssues ? '开启' : '关闭' });
  }
  const spScope = sp.openPrScope === 'authors' ? 'authors' : 'all';
  const dpScope = dp.openPrScope === 'authors' ? 'authors' : 'all';
  if (spScope !== dpScope) {
    diffs.push({ label: 'PR 上限统计口径', before: PR_OPEN_SCOPE_LABELS[spScope] || spScope, after: PR_OPEN_SCOPE_LABELS[dpScope] || dpScope });
  }
  if (JSON.stringify(sp.openPrAuthors || []) !== JSON.stringify(dp.openPrAuthors || [])) {
    diffs.push({ label: 'PR 配额计入作者', before: (sp.openPrAuthors || []).join(', ') || '无', after: (dp.openPrAuthors || []).join(', ') || '无' });
  }
  if (Boolean(sp.excludeDraftPrs !== false) !== Boolean(dp.excludeDraftPrs !== false)) {
    diffs.push({ label: '排除草稿 PR', before: sp.excludeDraftPrs !== false ? '排除' : '计入', after: dp.excludeDraftPrs !== false ? '排除' : '计入' });
  }
  if (JSON.stringify(sp.repoOpenPrLimits) !== JSON.stringify(dp.repoOpenPrLimits)) {
    const fmt = list => (list || []).map(x => (x.repository || '?') + '≤' + (x.maxOpenPrs ?? '?')).join(', ') || '无';
    diffs.push({ label: '仓库 PR 配额上限', before: fmt(sp.repoOpenPrLimits), after: fmt(dp.repoOpenPrLimits) });
  }
  return diffs;
}

function simulateGroupUnderDraft(group, draft) {
  const v = draft?.verification || {};
  const p = draft?.pr || {};
  const items = Array.isArray(group?.items) ? group.items : [];
  const urgentLower = new Set((v.urgentLabels || []).map(l => String(l || '').trim().toLowerCase()).filter(Boolean));
  const nonUrgentItems = items.filter(item => {
    if (!item.isUrgentException) return true;
    const matched = Array.isArray(item.matchedUrgentLabels) ? item.matchedUrgentLabels : [];
    return !matched.some(lbl => urgentLower.has(String(lbl || '').trim().toLowerCase()));
  });
  const eligible = nonUrgentItems.length ? nonUrgentItems : items;
  const oldestWait = eligible.reduce((max, item) => Math.max(max, Number(item.waitingMinutes || 0)), 0);
  const batchSize = Number.isInteger(Number(v.batchSize)) ? Number(v.batchSize) : 3;
  const maxWait = Number.isInteger(Number(v.maxWaitMinutes)) ? Number(v.maxWaitMinutes) : 10;

  let ready = false;
  let statusText = '';
  if (v.mode === 'per_issue' && p.mode === 'per_issue') {
    ready = items.length > 0;
    statusText = '逐单模式 · ' + items.length + ' 项逐单即时收口';
  } else if (v.mode === 'manual') {
    ready = false;
    statusText = '仅手动触发 · 积攒 ' + items.length + ' 项待手动发车';
  } else if (nonUrgentItems.length >= batchSize) {
    ready = true;
    statusText = '立即触发合批（已满 ' + nonUrgentItems.length + '/' + batchSize + ' 单）';
  } else if (maxWait > 0 && nonUrgentItems.length > 0 && oldestWait >= maxWait) {
    ready = true;
    statusText = '立即触发合批（等待 ' + oldestWait + 'm ≥ ' + maxWait + 'm）';
  } else if (nonUrgentItems.length === 0 && items.length > 0) {
    ready = true;
    statusText = items.length + ' 项均命中紧急直通标签';
  } else {
    statusText = '继续攒批（' + nonUrgentItems.length + '/' + batchSize + ' 单' + (maxWait > 0 ? ' · ' + oldestWait + '/' + maxWait + 'm' : '') + '）';
  }

  const quota = (p.repoOpenPrLimits || []).find(
    entry => String(entry?.repository || '').trim().toLowerCase() === String(group.repository || '').toLowerCase(),
  );
  return {
    repository: group.repository,
    itemCount: items.length,
    nonUrgentCount: nonUrgentItems.length,
    ready,
    statusText,
    draftMaxOpenPrs: quota ? quota.maxOpenPrs : null,
  };
}

function renderDeliveryPolicyPreview() {
  const container = $('intake-delivery-preview-body');
  if (!container) return;
  const project = currentIntakeProject();
  const simBadge = $('delivery-sim-badge');
  const queue = (snapshot?.deliveryQueues || []).find(item => item.projectId === intakeSelectedProjectId) || null;
  if (simBadge) {
    if (queue) {
      simBadge.hidden = false;
      simBadge.textContent = '待合批 ' + Number(queue.totalPendingCount || 0) + ' 项';
    } else {
      simBadge.hidden = true;
    }
  }

  if (!project) {
    container.replaceChildren(node('div', 'empty-box', '暂无项目交付策略'));
    return;
  }

  const d = intakeDraftDelivery;
  const v = d.verification;
  const p = d.pr;
  const frag = document.createDocumentFragment();

  // 1. Validation Errors & Advisory Warnings
  const issues = collectDeliveryValidationIssues(d);
  if (issues.length) {
    const warnList = node('div', 'intake-warn-list');
    for (const item of issues) {
      warnList.append(node('div', 'intake-warn-item' + (item.severity === 'error' ? ' err' : ''), (item.severity === 'error' ? '✕ ' : '⚠ ') + item.message));
    }
    frag.append(warnList);
  }

  // 2. Draft Policy Structured Summary
  const summaryCard = node('div', 'intake-diff-card');
  const summaryHead = node('div', 'intake-diff-head');
  summaryHead.append(node('span', '', '草稿策略生效摘要'));
  if (isDeliveryDirty()) {
    summaryHead.append(node('span', 'intake-dirty-pill', '待保存生效'));
  }
  summaryCard.append(summaryHead);

  let verTriggerRule = '';
  if (v.mode === 'batch') {
    const waitRule = Number(v.maxWaitMinutes) > 0 ? ('或等待 ≥ ' + v.maxWaitMinutes + ' 分钟') : '（不按超时自动触发）';
    verTriggerRule = '满 ' + (v.batchSize ?? '?') + ' 单' + waitRule + '自动合批验收';
  } else if (v.mode === 'per_issue') {
    verTriggerRule = '每单开发完成后立即独立实机验收';
  } else {
    verTriggerRule = '仅手动触发真机验收（紧急标签除外）';
  }

  const scopeSummary = p.openPrScope === 'authors'
    ? ('仅统计作者 [' + ((p.openPrAuthors || []).join(', ') || '未填') + ']')
    : '全仓所有人';
  const draftSummary = p.excludeDraftPrs !== false ? '排除草稿 PR' : '包含草稿 PR';
  const verSummaryRow = node('div', 'intake-pipeline-note', '真机验收：' + verTriggerRule + ' · 节点偏好：' + (VERIFICATION_TARGET_LABELS[v.targetPreference] || v.targetPreference) + ' · 排查期起实机：' + (v.allowInvestigationRealDevice ? '允许' : '关闭'));
  const prSummaryRow = node('div', 'intake-pipeline-note', 'PR 交付：' + (PR_MODE_LABELS[p.mode] || p.mode) + ' · 上限 ' + (p.maxIssuesPerPr ?? '?') + ' 单 / ' + (p.maxFilesPerPr ?? '?') + ' 文件 / ' + (p.maxLinesPerPr ?? '?') + ' 行 · 跨仓拆单：' + (p.splitCrossRepoIssues ? '开启' : '关闭') + ' · 配额口径：' + scopeSummary + '（' + draftSummary + '）');
  summaryCard.append(verSummaryRow, prSummaryRow);

  const quotaTags = node('div', 'intake-chips-box');
  if (!p.repoOpenPrLimits.length) {
    quotaTags.append(node('span', 'intake-meta-pill', '仓库开放 PR 上限：未限制'));
  } else {
    for (const q of p.repoOpenPrLimits) {
      quotaTags.append(node('span', 'intake-meta-pill mono', (q.repository || '未填写') + ' ≤ ' + (q.maxOpenPrs ?? '?') + ' PR'));
    }
  }
  summaryCard.append(quotaTags);
  frag.append(summaryCard);

  // 3. Diff vs Saved Policy
  const savedPolicy = (() => {
    try { return JSON.parse(intakeSavedDeliveryJson); } catch { return defaultDeliveryPolicy(); }
  })();
  const diffs = collectDeliveryDiffs(savedPolicy, d);
  const diffSec = node('div', 'intake-preview-section');
  diffSec.append(node('div', 'intake-preview-section-head', '相对当前已保存策略的差异'));
  if (!diffs.length) {
    diffSec.append(node('div', 'intake-pipeline-note', '当前配置与已保存运行中的策略一致。'));
  } else {
    const diffList = node('div', 'delivery-diff-list');
    for (const diff of diffs) {
      const row = node('div', 'delivery-diff-row');
      row.append(node('span', '', diff.label), node('span', 'mono', diff.before + ' → ' + diff.after));
      diffList.append(row);
    }
    diffSec.append(diffList);
  }
  frag.append(diffSec);

  // 4. Live Queue Simulation
  const simSec = node('div', 'intake-preview-section');
  const simHead = node('div', 'intake-preview-section-head');
  simHead.append(
    node('span', '', '当前待合批队列实时模拟'),
    node('span', 'intake-pane-hint', queue ? ('共 ' + queue.totalPendingCount + ' 项待交付') : '暂无快照数据'),
  );
  simSec.append(simHead);

  if (!queue || !queue.groups || !queue.groups.length) {
    simSec.append(node('div', 'intake-pipeline-note', '当前项目暂无待合批已完成任务；策略保存后将自动同步项目协调者并在下批交付时生效。'));
  } else {
    const sims = queue.groups.map(group => simulateGroupUnderDraft(group, d));
    const readyGroups = sims.filter(s => s.ready);
    const waitingGroups = sims.filter(s => !s.ready);
    const readyItemsCount = readyGroups.reduce((sum, s) => sum + s.itemCount, 0);
    const waitingItemsCount = waitingGroups.reduce((sum, s) => sum + s.itemCount, 0);

    const kpiGrid = node('div', 'intake-kpi-grid');
    const cReady = node('div', 'intake-kpi-card' + (readyItemsCount > 0 ? ' safe' : ''));
    cReady.append(
      node('div', 'intake-kpi-label', '按草稿立即满足触发'),
      node('div', 'intake-kpi-value tnum', readyItemsCount + ' 单'),
      node('div', 'intake-kpi-sub', readyGroups.length + ' 个仓库分组将立即可发车'),
    );
    const cWait = node('div', 'intake-kpi-card');
    cWait.append(
      node('div', 'intake-kpi-label', '按草稿继续攒批/待命'),
      node('div', 'intake-kpi-value tnum', waitingItemsCount + ' 单'),
      node('div', 'intake-kpi-sub', waitingGroups.length + ' 个仓库分组将继续等待'),
    );
    kpiGrid.append(cReady, cWait);
    simSec.append(kpiGrid);

    const simList = node('div', 'delivery-sim-list');
    for (const s of sims) {
      const card = node('div', 'delivery-sim-item' + (s.ready ? ' ready' : ''));
      const top = node('div', 'intake-diff-head');
      top.append(
        node('span', 'mono', s.repository),
        node('span', 'tnum', s.itemCount + ' 项待交付' + (s.draftMaxOpenPrs ? (' · PR≤' + s.draftMaxOpenPrs) : '')),
      );
      card.append(top, node('span', '', s.statusText));
      simList.append(card);
    }
    simSec.append(simList);
  }
  frag.append(simSec);

  container.replaceChildren(frag);
}

function captureRemoteNodesFocusState() {
  const active = document.activeElement;
  if (!active || !active.dataset || !active.dataset.rnodeFocus) return null;
  return {
    key: active.dataset.rnodeFocus,
    start: typeof active.selectionStart === 'number' ? active.selectionStart : null,
    end: typeof active.selectionEnd === 'number' ? active.selectionEnd : null,
  };
}

function restoreRemoteNodesFocusState(saved) {
  if (!saved || !saved.key) return;
  const root = $('remote-nodes-editor');
  if (!root || typeof root.querySelectorAll !== 'function') return;
  const candidates = root.querySelectorAll('[data-rnode-focus]');
  for (const el of candidates) {
    if (el.dataset && el.dataset.rnodeFocus === saved.key) {
      if (typeof el.focus === 'function') el.focus();
      if (typeof el.setSelectionRange === 'function' && saved.start !== null && saved.end !== null) {
        try { el.setSelectionRange(saved.start, saved.end); } catch {}
      }
      return;
    }
  }
}

function buildRemoteNodesSavePayload() {
  const canonical = canonicalRemoteNodesDraft(remoteNodesDraft);
  const nodesRecord = {};
  for (const item of canonical.nodes) {
    nodesRecord[item.name] = {
      sshTarget: item.sshTarget,
      ...(item.host ? { host: item.host } : { host: '' }),
      ...(item.sshArgs.length ? { sshArgs: item.sshArgs } : { sshArgs: [] }),
      ...(item.remoteHome ? { remoteHome: item.remoteHome } : { remoteHome: '' }),
      ...(item.remoteDataDir ? { remoteDataDir: item.remoteDataDir } : { remoteDataDir: '' }),
      ...(item.remoteSkillPath ? { remoteSkillPath: item.remoteSkillPath } : { remoteSkillPath: '' }),
      projectDirectories: item.projectDirectories,
      ...(item.agyExecutable ? { agyExecutable: item.agyExecutable } : { agyExecutable: '' }),
      maxConcurrentWorkers: item.maxConcurrentWorkers,
    };
  }
  return {
    mcpPublicHost: canonical.mcpPublicHost,
    localMaxConcurrentWorkers: canonical.localMaxConcurrentWorkers,
    nodes: nodesRecord,
  };
}

function onRemoteNodesDraftMutated(options) {
  renderIntakeHeaderPills();
  renderIntakeFooter();
  renderRemoteNodesPreview();
  if (options?.rerenderEditor) {
    const savedFocus = captureRemoteNodesFocusState();
    renderRemoteNodesEditor();
    restoreRemoteNodesFocusState(savedFocus);
  }
}

async function runRemoteNodeSkillsCheck(item) {
  if (!isRemoteNodesEditable() || remoteNodeSkillBusyKey) return;
  const name = String(item.name || '').trim();
  const sshTarget = String(item.sshTarget || '').trim();
  if (!name || !sshTarget) {
    setIntakeBanner('err', '请先填写节点标识和 SSH 目标后再检查技能状态');
    return;
  }
  remoteNodeSkillBusyKey = 'check:' + item.uid;
  setIntakeBanner(null, '');
  renderRemoteNodesEditor();
  renderRemoteNodesPreview();
  try {
    const canonical = canonicalRemoteNodesDraft(remoteNodesDraft);
    const matched = canonical.nodes.find(entry => entry.name === name);
    const response = await commandFetch('/api/remote-nodes/skills/check', {
      method: 'POST',
      body: JSON.stringify({
        nodeName: name,
        sshTarget,
        ...(String(item.host || '').trim() ? { host: String(item.host || '').trim() } : {}),
        ...(matched?.sshArgs?.length ? { sshArgs: matched.sshArgs } : {}),
      }),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(payload?.error || ('检查远端技能失败 · HTTP ' + response.status));
    }
    remoteNodeSkillResults.set(item.uid, payload);
    const s = payload.summary || { synced: 0, total: 0, drifted: 0, missingRemote: 0 };
    const needSync = Number(s.drifted || 0) + Number(s.missingRemote || 0);
    showToast(payload.ok
      ? ('节点 ' + name + ' 技能全部一致（' + s.synced + '/' + s.total + '）')
      : ('节点 ' + name + ' 检测到 ' + needSync + ' 项技能漂移/缺失，可一键同步'));
  } catch (error) {
    setIntakeBanner('err', error?.message || String(error));
  } finally {
    remoteNodeSkillBusyKey = '';
    renderRemoteNodesEditor();
    renderRemoteNodesPreview();
  }
}

async function runRemoteNodeSkillsSync(item, targetSkills) {
  if (!isRemoteNodesEditable() || remoteNodeSkillBusyKey) return;
  const name = String(item.name || '').trim();
  const sshTarget = String(item.sshTarget || '').trim();
  if (!name || !sshTarget) {
    setIntakeBanner('err', '请先填写节点标识和 SSH 目标后再同步技能');
    return;
  }
  remoteNodeSkillBusyKey = 'sync:' + item.uid;
  setIntakeBanner('ok', '正在将本机技能同步至节点 ' + name + ' 并做摘要回检…');
  renderRemoteNodesEditor();
  renderRemoteNodesPreview();
  try {
    const canonical = canonicalRemoteNodesDraft(remoteNodesDraft);
    const matched = canonical.nodes.find(entry => entry.name === name);
    const response = await commandFetch('/api/remote-nodes/skills/sync', {
      method: 'POST',
      body: JSON.stringify({
        nodeName: name,
        sshTarget,
        ...(String(item.host || '').trim() ? { host: String(item.host || '').trim() } : {}),
        ...(matched?.sshArgs?.length ? { sshArgs: matched.sshArgs } : {}),
        ...(Array.isArray(targetSkills) && targetSkills.length > 0 ? { skills: targetSkills, forceAll: true } : {}),
      }),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(payload?.error || ('同步远端技能失败 · HTTP ' + response.status));
    }
    if (payload.check) remoteNodeSkillResults.set(item.uid, payload.check);
    setIntakeBanner(payload.ok ? 'ok' : 'warn', payload.note || '远端技能同步完成');
    showToast(payload.note || ('节点 ' + name + ' 技能同步完成'));
  } catch (error) {
    setIntakeBanner('err', error?.message || String(error));
  } finally {
    remoteNodeSkillBusyKey = '';
    renderRemoteNodesEditor();
    renderRemoteNodesPreview();
  }
}

async function runRemoteNodeProbe(item) {
  if (!isRemoteNodesEditable() || remoteNodeProbingKey) return;
  const name = String(item.name || '').trim() || item.uid;
  const sshTarget = String(item.sshTarget || '').trim();
  if (!sshTarget) {
    setIntakeBanner('err', '请先填写 SSH 目标后再测试连通性');
    return;
  }
  remoteNodeProbingKey = item.uid;
  setIntakeBanner(null, '');
  renderRemoteNodesEditor();
  renderRemoteNodesPreview();
  try {
    const canonical = canonicalRemoteNodesDraft(remoteNodesDraft);
    const matched = canonical.nodes.find(entry => entry.name === String(item.name || '').trim());
    const response = await commandFetch('/api/remote-nodes/probe', {
      method: 'POST',
      body: JSON.stringify({
        ...(String(item.name || '').trim() ? { nodeName: String(item.name || '').trim() } : {}),
        sshTarget,
        ...(String(item.host || '').trim() ? { host: String(item.host || '').trim() } : {}),
        ...(matched?.sshArgs?.length ? { sshArgs: matched.sshArgs } : {}),
        ...(String(item.agyExecutable || '').trim() ? { agyExecutable: String(item.agyExecutable || '').trim() } : {}),
        ...(canonical.mcpPublicHost ? { mcpPublicHost: canonical.mcpPublicHost } : {}),
        projectDirectories: matched?.projectDirectories || {},
      }),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(payload?.error || ('连通性测试失败 · HTTP ' + response.status));
    }
    remoteNodeProbeResults.set(item.uid, {
      nodeName: name,
      testedAt: Date.now(),
      ...payload,
    });
    showToast(payload.ok ? ('节点 ' + name + ' 连通性体检全部通过') : ('节点 ' + name + ' 检测到异常，请查看右侧体检报告'));
  } catch (error) {
    remoteNodeProbeResults.set(item.uid, {
      nodeName: name,
      testedAt: Date.now(),
      ok: false,
      latencyMs: 0,
      sshOk: false,
      sshDetail: error?.message || String(error),
      agyOk: false,
      agyDetail: '未完成检测',
      mcpCallbackOk: false,
      mcpCallbackDetail: '未完成检测',
      projectChecks: [],
    });
    setIntakeBanner('err', error?.message || String(error));
  } finally {
    remoteNodeProbingKey = '';
    renderRemoteNodesEditor();
    renderRemoteNodesPreview();
  }
}

function renderRemoteNodesEditor() {
  const container = $('remote-nodes-editor');
  if (!container) return;
  const editable = isRemoteNodesEditable() && !intakeSaving;
  const frag = document.createDocumentFragment();

  if (!remoteNodesConfigData) {
    frag.append(node('div', 'delivery-field-hint', remoteNodesLoading ? '正在加载远端节点与局域网配置…' : '尚未加载远端节点配置'));
    container.replaceChildren(frag);
    return;
  }

  // 1. Local execution node & LAN callback card
  const localInfo = remoteNodesConfigData.localNode || { maxConcurrentWorkers: null, runningCount: 0, queuedCount: 0 };
  const localLimitParsed = parseConcurrencyLimitValue(remoteNodesDraft.localMaxConcurrentWorkers);
  const localCard = node('div', 'remote-node-card');
  const localHead = node('div', 'remote-node-head');
  const localTitle = node('div', 'remote-node-title-row');
  localTitle.append(
    node('span', 'delivery-card-title', '本机执行节点（local）与局域网回调'),
    node(
      'span',
      'intake-repo-badge' + (localInfo.runningCount > 0 ? '' : ' paused'),
      localInfo.runningCount > 0 ? ('运行中 ' + localInfo.runningCount) : '空闲',
    ),
  );
  if (localInfo.queuedCount > 0) {
    localTitle.append(node('span', 'intake-repo-badge', '排队中 ' + localInfo.queuedCount));
  }
  localTitle.append(
    node(
      'span',
      'intake-repo-badge',
      localLimitParsed.ok && localLimitParsed.value !== null ? ('并发上限 ' + localLimitParsed.value) : '不限并发',
    ),
    node('span', 'intake-repo-badge', 'MCP ' + (remoteNodesConfigData.mcpCallback?.listenHost || '0.0.0.0') + ' · 动态端口'),
  );
  localHead.append(localTitle);
  localCard.append(localHead);

  const localConcField = node('div', 'delivery-field');
  localConcField.append(
    node('label', 'delivery-field-label', '本机最大并发 Worker 数'),
    node('div', 'delivery-field-hint', '控制本机同时运行的子代理数量（不含协调者）；留空为不限，设为 1 可避免多路编译/测试抢核导致电脑卡顿，保存即热生效。'),
  );
  const localConcRow = node('div', 'remote-concurrency-row');
  const localConcInput = node('input', 'delivery-num-input mono remote-concurrency-input');
  localConcInput.type = 'number';
  localConcInput.min = '1';
  localConcInput.max = '64';
  localConcInput.step = '1';
  localConcInput.value = remoteNodesDraft.localMaxConcurrentWorkers || '';
  localConcInput.placeholder = '不限';
  localConcInput.disabled = !editable;
  localConcInput.dataset.rnodeFocus = 'localMaxConcurrentWorkers';
  localConcInput.addEventListener('input', () => {
    remoteNodesDraft.localMaxConcurrentWorkers = localConcInput.value;
    onRemoteNodesDraftMutated({ rerenderEditor: false });
  });
  localConcRow.append(localConcInput);
  for (const preset of [
    { val: '1', label: '1（防卡顿）' },
    { val: '2', label: '2' },
    { val: '3', label: '3' },
    { val: '', label: '不限' },
  ]) {
    const active = String(remoteNodesDraft.localMaxConcurrentWorkers || '').trim() === preset.val;
    const chip = node('button', 'remote-ip-chip' + (active ? ' active' : ''), preset.label);
    chip.type = 'button';
    chip.disabled = !editable;
    chip.addEventListener('click', () => {
      if (!editable) return;
      remoteNodesDraft.localMaxConcurrentWorkers = preset.val;
      onRemoteNodesDraftMutated({ rerenderEditor: true });
    });
    localConcRow.append(chip);
  }
  localConcField.append(localConcRow);
  localCard.append(localConcField);

  const hostField = node('div', 'delivery-field');
  hostField.append(
    node('label', 'delivery-field-label', '本机回调 IP（mcpPublicHost）'),
    node('div', 'delivery-field-hint', '远端 Worker 通过此 IP 回调本机协调者工具；本机换 IP 后点下方检测芯片或直接修改，保存后立即热生效。'),
  );
  const hostInput = node('input', 'delivery-num-input mono');
  hostInput.type = 'text';
  hostInput.value = remoteNodesDraft.mcpPublicHost || '';
  hostInput.placeholder = '例如 192.168.5.159';
  hostInput.disabled = !editable;
  hostInput.dataset.rnodeFocus = 'mcpPublicHost';
  hostInput.addEventListener('input', () => {
    remoteNodesDraft.mcpPublicHost = hostInput.value;
    onRemoteNodesDraftMutated({ rerenderEditor: false });
  });
  hostField.append(hostInput);

  const detectedIps = Array.isArray(remoteNodesConfigData.localLanIps) ? remoteNodesConfigData.localLanIps : [];
  const chipsRow = node('div', 'remote-ip-chips');
  if (detectedIps.length) {
    chipsRow.append(node('span', 'delivery-field-hint', '检测到本机局域网 IP：'));
    for (const ip of detectedIps) {
      const chip = node('button', 'remote-ip-chip' + (String(remoteNodesDraft.mcpPublicHost || '').trim() === ip ? ' active' : ''), ip);
      chip.type = 'button';
      chip.disabled = !editable;
      chip.title = '点击一键填入 ' + ip;
      chip.addEventListener('click', () => {
        if (!editable) return;
        remoteNodesDraft.mcpPublicHost = ip;
        onRemoteNodesDraftMutated({ rerenderEditor: true });
      });
      chipsRow.append(chip);
    }
  } else {
    chipsRow.append(node('span', 'delivery-field-hint', '暂未检测到非回环 IPv4 网卡地址，可手动输入或点击右上角「检测本机 IP」。'));
  }
  hostField.append(chipsRow);
  localCard.append(hostField);
  frag.append(localCard);

  // 2. Remote nodes list
  const nodes = Array.isArray(remoteNodesDraft.nodes) ? remoteNodesDraft.nodes : [];
  if (nodes.length === 0) {
    const emptyCard = node('div', 'remote-node-card');
    emptyCard.append(node('div', 'delivery-field-hint', '当前未配置远端 SSH 执行节点；可点击右上角「+ 添加节点」接入局域网 Mac / Linux 工作机。'));
    frag.append(emptyCard);
  }

  const projects = Array.isArray(remoteNodesConfigData.projects) ? remoteNodesConfigData.projects : [];
  for (let idx = 0; idx < nodes.length; idx++) {
    const item = nodes[idx];
    const card = node('div', 'remote-node-card');
    const head = node('div', 'remote-node-head');
    const left = node('div', 'remote-node-title-row');
    if (item.isNew) {
      const nameInput = node('input', 'intake-text-input mono');
      nameInput.type = 'text';
      nameInput.value = item.name;
      nameInput.placeholder = '节点标识（如 mac-ydk）';
      nameInput.disabled = !editable;
      nameInput.dataset.rnodeFocus = 'name:' + item.uid;
      nameInput.addEventListener('input', () => {
        item.name = nameInput.value;
        onRemoteNodesDraftMutated({ rerenderEditor: false });
      });
      left.append(nameInput);
    } else {
      left.append(node('span', 'delivery-card-title mono', item.name));
      left.append(node(
        'span',
        'intake-repo-badge' + (item.activeWorkCount > 0 ? '' : ' paused'),
        item.activeWorkCount > 0 ? ('运行中 ' + item.activeWorkCount) : '空闲',
      ));
      if (item.queuedCount > 0) {
        left.append(node('span', 'intake-repo-badge', '排队中 ' + item.queuedCount));
      }
      const itemLimitParsed = parseConcurrencyLimitValue(item.maxConcurrentWorkers);
      left.append(node(
        'span',
        'intake-repo-badge',
        itemLimitParsed.ok && itemLimitParsed.value !== null ? ('并发上限 ' + itemLimitParsed.value) : '不限并发',
      ));
      if (item.workerProfilesEnabled) {
        left.append(node('span', 'intake-repo-badge', '已启用派单'));
      }
    }

    const actions = node('div', 'remote-node-actions');
    const skillBusy = Boolean(remoteNodeSkillBusyKey);
    const checkSkillsBtn = node('button', 'tool-btn', remoteNodeSkillBusyKey === ('check:' + item.uid) ? '检测中…' : '检查技能');
    checkSkillsBtn.type = 'button';
    checkSkillsBtn.disabled = !editable || Boolean(remoteNodeProbingKey) || skillBusy;
    checkSkillsBtn.title = '比对本机与该节点关键技能的摘要指纹';
    checkSkillsBtn.addEventListener('click', () => { void runRemoteNodeSkillsCheck(item); });
    actions.append(checkSkillsBtn);

    const syncSkillsBtn = node('button', 'tool-btn', remoteNodeSkillBusyKey === ('sync:' + item.uid) ? '同步中…' : '同步技能');
    syncSkillsBtn.type = 'button';
    syncSkillsBtn.disabled = !editable || Boolean(remoteNodeProbingKey) || skillBusy;
    syncSkillsBtn.title = '幂等推送本机发生漂移或远端缺失的技能并回检一致';
    syncSkillsBtn.addEventListener('click', () => { void runRemoteNodeSkillsSync(item); });
    actions.append(syncSkillsBtn);

    const probeBtn = node('button', 'tool-btn', remoteNodeProbingKey === item.uid ? '测试中…' : '测试连通性');
    probeBtn.type = 'button';
    probeBtn.disabled = !editable || Boolean(remoteNodeProbingKey) || skillBusy;
    probeBtn.addEventListener('click', () => { void runRemoteNodeProbe(item); });
    actions.append(probeBtn);

    const delBtn = node('button', 'intake-del-btn', '移除');
    delBtn.type = 'button';
    delBtn.disabled = !editable || item.activeWorkCount > 0;
    delBtn.title = item.activeWorkCount > 0 ? '该节点存在进行中任务，暂不可移除' : '移除该远端节点';
    delBtn.addEventListener('click', () => {
      if (!editable || item.activeWorkCount > 0) return;
      remoteNodesDraft.nodes.splice(idx, 1);
      onRemoteNodesDraftMutated({ rerenderEditor: true });
    });
    actions.append(delBtn);

    head.append(left, actions);
    card.append(head);

    const primaryGrid = node('div', 'delivery-field-row-2');

    const hostCol = node('div', 'delivery-field');
    hostCol.append(
      node('label', 'delivery-field-label', '远端 IP / 主机覆写（host）'),
      node('div', 'delivery-field-hint', '远端换 IP 时直接改这里，自动覆盖 SSH HostName，无需改 ~/.ssh/config'),
    );
    const nodeHostInput = node('input', 'delivery-num-input mono');
    nodeHostInput.type = 'text';
    nodeHostInput.value = item.host || '';
    nodeHostInput.placeholder = '留空沿用 SSH 配置（如 192.168.5.107）';
    nodeHostInput.disabled = !editable;
    nodeHostInput.dataset.rnodeFocus = 'host:' + item.uid;
    nodeHostInput.addEventListener('input', () => {
      item.host = nodeHostInput.value;
      onRemoteNodesDraftMutated({ rerenderEditor: false });
    });
    hostCol.append(nodeHostInput);

    const targetCol = node('div', 'delivery-field');
    targetCol.append(
      node('label', 'delivery-field-label', 'SSH 目标（sshTarget）'),
      node('div', 'delivery-field-hint', '支持本机 SSH 别名（如 mac-ydk）或 user@ip'),
    );
    const targetInput = node('input', 'delivery-num-input mono');
    targetInput.type = 'text';
    targetInput.value = item.sshTarget || '';
    targetInput.placeholder = '例如 mac-ydk';
    targetInput.disabled = !editable;
    targetInput.dataset.rnodeFocus = 'target:' + item.uid;
    targetInput.addEventListener('input', () => {
      item.sshTarget = targetInput.value;
      onRemoteNodesDraftMutated({ rerenderEditor: false });
    });
    targetCol.append(targetInput);

    primaryGrid.append(hostCol, targetCol);
    card.append(primaryGrid);

    const nodeConcField = node('div', 'delivery-field');
    nodeConcField.append(
      node('label', 'delivery-field-label', '最大并发 Worker 数'),
      node('div', 'delivery-field-hint', '限制该远端节点同时执行的子代理数量（留空表示不限），修改保存后立即热生效。'),
    );
    const nodeConcRow = node('div', 'remote-concurrency-row');
    const nodeConcInput = node('input', 'delivery-num-input mono remote-concurrency-input');
    nodeConcInput.type = 'number';
    nodeConcInput.min = '1';
    nodeConcInput.max = '64';
    nodeConcInput.step = '1';
    nodeConcInput.value = item.maxConcurrentWorkers || '';
    nodeConcInput.placeholder = '不限';
    nodeConcInput.disabled = !editable;
    nodeConcInput.dataset.rnodeFocus = 'conc:' + item.uid;
    nodeConcInput.addEventListener('input', () => {
      item.maxConcurrentWorkers = nodeConcInput.value;
      onRemoteNodesDraftMutated({ rerenderEditor: false });
    });
    nodeConcRow.append(nodeConcInput);
    for (const preset of [
      { val: '1', label: '1' },
      { val: '2', label: '2' },
      { val: '3', label: '3' },
      { val: '4', label: '4' },
      { val: '', label: '不限' },
    ]) {
      const active = String(item.maxConcurrentWorkers || '').trim() === preset.val;
      const chip = node('button', 'remote-ip-chip' + (active ? ' active' : ''), preset.label);
      chip.type = 'button';
      chip.disabled = !editable;
      chip.addEventListener('click', () => {
        if (!editable) return;
        item.maxConcurrentWorkers = preset.val;
        onRemoteNodesDraftMutated({ rerenderEditor: true });
      });
      nodeConcRow.append(chip);
    }
    nodeConcField.append(nodeConcRow);
    card.append(nodeConcField);

    const advOpen = Boolean(remoteNodeUiState.get(item.uid)?.advOpen);
    const advToggle = node('button', 'remote-node-adv-toggle', (advOpen ? '▾ 收起' : '▸ 展开') + '高级路径与 SSH 参数');
    advToggle.type = 'button';
    advToggle.addEventListener('click', () => {
      const prev = remoteNodeUiState.get(item.uid) || {};
      remoteNodeUiState.set(item.uid, { ...prev, advOpen: !advOpen });
      renderRemoteNodesEditor();
    });
    card.append(advToggle);

    if (advOpen) {
      const advBox = node('div', 'remote-node-adv-box');
      const rowA = node('div', 'delivery-field-row-2');

      const homeField = node('div', 'delivery-field');
      homeField.append(node('label', 'delivery-field-label', '远端主目录（remoteHome）'));
      const homeInput = node('input', 'delivery-num-input mono');
      homeInput.type = 'text';
      homeInput.value = item.remoteHome || '';
      homeInput.placeholder = '/Users/mac-ydk';
      homeInput.disabled = !editable;
      homeInput.dataset.rnodeFocus = 'home:' + item.uid;
      homeInput.addEventListener('input', () => {
        item.remoteHome = homeInput.value;
        onRemoteNodesDraftMutated({ rerenderEditor: false });
      });
      homeField.append(homeInput);

      const agyField = node('div', 'delivery-field');
      agyField.append(node('label', 'delivery-field-label', '远端 AGY 路径（agy.executable）'));
      const agyInput = node('input', 'delivery-num-input mono');
      agyInput.type = 'text';
      agyInput.value = item.agyExecutable || '';
      agyInput.placeholder = '/Users/mac-ydk/.local/bin/agy';
      agyInput.disabled = !editable;
      agyInput.dataset.rnodeFocus = 'agy:' + item.uid;
      agyInput.addEventListener('input', () => {
        item.agyExecutable = agyInput.value;
        onRemoteNodesDraftMutated({ rerenderEditor: false });
      });
      agyField.append(agyInput);
      rowA.append(homeField, agyField);
      advBox.append(rowA);

      for (const proj of projects) {
        const pField = node('div', 'delivery-field');
        pField.append(node('label', 'delivery-field-label', '项目「' + proj.name + '」远端工作区（' + proj.id + '）'));
        const pInput = node('input', 'delivery-num-input mono');
        pInput.type = 'text';
        pInput.value = item.projectDirectories?.[proj.id] || '';
        pInput.placeholder = '/Users/mac-ydk/workspace/opentest-github';
        pInput.disabled = !editable;
        pInput.dataset.rnodeFocus = 'proj:' + item.uid + ':' + proj.id;
        pInput.addEventListener('input', () => {
          item.projectDirectories = { ...(item.projectDirectories || {}), [proj.id]: pInput.value };
          onRemoteNodesDraftMutated({ rerenderEditor: false });
        });
        pField.append(pInput);
        advBox.append(pField);
      }

      const argsField = node('div', 'delivery-field');
      argsField.append(node('label', 'delivery-field-label', '附加 SSH 参数（空格分隔，可选）'));
      const argsInput = node('input', 'delivery-num-input mono');
      argsInput.type = 'text';
      argsInput.value = item.sshArgsText || '';
      argsInput.placeholder = '例如 -p 2222';
      argsInput.disabled = !editable;
      argsInput.dataset.rnodeFocus = 'args:' + item.uid;
      argsInput.addEventListener('input', () => {
        item.sshArgsText = argsInput.value;
        onRemoteNodesDraftMutated({ rerenderEditor: false });
      });
      argsField.append(argsInput);
      advBox.append(argsField);

      card.append(advBox);
    }

    frag.append(card);
  }

  container.replaceChildren(frag);
}

function renderRemoteNodesPreview() {
  const container = $('remote-nodes-preview-body');
  const statusPill = $('remote-nodes-status-pill');
  if (!container) return;
  const frag = document.createDocumentFragment();

  const dirty = isRemoteNodesDirty();
  if (statusPill) {
    statusPill.hidden = !remoteNodesConfigData;
    statusPill.textContent = dirty ? '待保存热生效' : '已与运行态同步';
  }

  // 1. Diff summary
  const diffSec = node('div', 'delivery-policy-card');
  diffSec.append(node('div', 'delivery-card-title', '热生效变更摘要'));
  const savedObj = JSON.parse(remoteNodesSavedJson || '{"mcpPublicHost":"","localMaxConcurrentWorkers":null,"nodes":[]}');
  const draftObj = canonicalRemoteNodesDraft(remoteNodesDraft);
  const diffLines = [];
  if (savedObj.localMaxConcurrentWorkers !== draftObj.localMaxConcurrentWorkers) {
    diffLines.push([
      '本机并发上限',
      formatConcurrencyLabel(savedObj.localMaxConcurrentWorkers) + ' → ' + formatConcurrencyLabel(draftObj.localMaxConcurrentWorkers),
    ]);
  }
  if (savedObj.mcpPublicHost !== draftObj.mcpPublicHost) {
    diffLines.push(['本机回调 IP', (savedObj.mcpPublicHost || '未设置') + ' → ' + (draftObj.mcpPublicHost || '未设置')]);
  }
  const savedByName = new Map((savedObj.nodes || []).map(item => [item.name, item]));
  const draftByName = new Map((draftObj.nodes || []).map(item => [item.name, item]));
  for (const [name, cur] of draftByName.entries()) {
    const prev = savedByName.get(name);
    if (!prev) {
      diffLines.push(['新增节点 ' + name, cur.sshTarget + (cur.host ? (' (' + cur.host + ')') : '') + (cur.maxConcurrentWorkers !== null ? (' · 并发≤' + cur.maxConcurrentWorkers) : '')]);
      continue;
    }
    if (prev.maxConcurrentWorkers !== cur.maxConcurrentWorkers) {
      diffLines.push([
        name + ' · 并发上限',
        formatConcurrencyLabel(prev.maxConcurrentWorkers) + ' → ' + formatConcurrencyLabel(cur.maxConcurrentWorkers),
      ]);
    }
    if (prev.host !== cur.host) {
      diffLines.push([name + ' · 远端 IP', (prev.host || '沿用 SSH 配置') + ' → ' + (cur.host || '沿用 SSH 配置')]);
    }
    if (prev.sshTarget !== cur.sshTarget) {
      diffLines.push([name + ' · SSH 目标', prev.sshTarget + ' → ' + cur.sshTarget]);
    }
    if (prev.remoteHome !== cur.remoteHome || prev.agyExecutable !== cur.agyExecutable || JSON.stringify(prev.projectDirectories) !== JSON.stringify(cur.projectDirectories) || JSON.stringify(prev.sshArgs) !== JSON.stringify(cur.sshArgs)) {
      diffLines.push([name + ' · 高级参数', '路径或 SSH 参数已调整']);
    }
  }
  for (const name of savedByName.keys()) {
    if (!draftByName.has(name)) {
      diffLines.push(['移除节点 ' + name, '保存后将从执行路由中注销']);
    }
  }
  if (diffLines.length === 0) {
    diffSec.append(node('div', 'delivery-field-hint', '当前无未保存变更。修改节点并发上限或网络地址后，保存即原子写入配置并实时热刷新，无需重启 Agent Loop。'));
  } else {
    const list = node('div', 'delivery-diff-list');
    for (const [k, v] of diffLines) {
      const row = node('div', 'delivery-diff-row');
      row.append(node('span', '', k), node('span', 'mono', v));
      list.append(row);
    }
    diffSec.append(list);
  }
  frag.append(diffSec);

  // 1.5 Live concurrency slots overview
  if (remoteNodesConfigData) {
    const slotSec = node('div', 'delivery-policy-card');
    slotSec.append(node('div', 'delivery-card-title', '当前各节点实时并发槽位'));
    const slotList = node('div', 'delivery-diff-list');
    const localInfo = remoteNodesConfigData.localNode || { maxConcurrentWorkers: null, runningCount: 0, queuedCount: 0 };
    const localRow = node('div', 'delivery-diff-row');
    localRow.append(
      node('span', '', '本机 (local)'),
      node(
        'span',
        'mono',
        '运行中 ' + localInfo.runningCount + ' / ' + formatConcurrencyLabel(localInfo.maxConcurrentWorkers)
          + (localInfo.queuedCount > 0 ? (' · 排队 ' + localInfo.queuedCount) : ''),
      ),
    );
    slotList.append(localRow);
    const savedNodes = Array.isArray(remoteNodesConfigData.nodes) ? remoteNodesConfigData.nodes : [];
    for (const n of savedNodes) {
      const r = node('div', 'delivery-diff-row');
      r.append(
        node('span', 'mono', n.name),
        node(
          'span',
          'mono',
          '运行中 ' + Number(n.activeWorkCount || 0) + ' / ' + formatConcurrencyLabel(n.maxConcurrentWorkers)
            + (Number(n.queuedCount || 0) > 0 ? (' · 排队 ' + n.queuedCount) : ''),
        ),
      );
      slotList.append(r);
    }
    slotSec.append(slotList);
    frag.append(slotSec);
  }

  // 2. Connectivity probe reports
  const probeSec = node('div', 'delivery-policy-card');
  probeSec.append(node('div', 'delivery-card-title', '节点连通性体检报告'));
  if (remoteNodeProbingKey) {
    probeSec.append(node('div', 'delivery-field-hint', '正在实时执行 SSH、远端 AGY 与局域网 MCP 反向回调探测，请稍候…'));
  }
  const nodes = Array.isArray(remoteNodesDraft.nodes) ? remoteNodesDraft.nodes : [];
  let hasAnyProbe = false;
  for (const item of nodes) {
    const report = remoteNodeProbeResults.get(item.uid);
    if (!report) continue;
    hasAnyProbe = true;
    const pCard = node('div', 'remote-probe-card ' + (report.ok ? 'ok' : 'err'));
    const pHead = node('div', 'remote-node-title-row');
    pHead.append(
      node('strong', 'mono', report.nodeName || item.name || '未命名节点'),
      node('span', 'intake-access-pill ' + (report.ok ? 'ok' : 'warn'), report.ok ? '全部畅通' : '存在异常'),
    );
    pCard.append(pHead);
    const rows = [
      ['SSH 连通', report.sshOk, report.sshDetail],
      ['远端 AGY', report.agyOk, report.agyDetail],
      ['局域网 MCP 回调', report.mcpCallbackOk, report.mcpCallbackDetail],
    ];
    for (const check of report.projectChecks || []) {
      rows.push(['目录 ' + check.projectId, check.exists, check.exists ? ('存在 · ' + check.path) : ('缺失 · ' + check.path)]);
    }
    for (const [label, ok, detail] of rows) {
      const r = node('div', 'remote-probe-row ' + (ok ? 'ok' : 'err'));
      r.append(node('span', '', (ok ? '✓ ' : '✕ ') + label), node('span', 'remote-probe-detail mono', detail));
      pCard.append(r);
    }
    probeSec.append(pCard);
  }
  if (!hasAnyProbe && !remoteNodeProbingKey) {
    probeSec.append(node('div', 'delivery-field-hint', '点击任意远端节点卡片右上角的「测试连通性」，即可在不消耗模型额度的前提下验证新 IP 的 SSH 连通、远端 AGY 与局域网 MCP 回调双向可达。'));
  }
  frag.append(probeSec);

  // 3. Remote skills drift & one-click sync reports
  const skillsSec = node('div', 'delivery-policy-card');
  skillsSec.append(node('div', 'delivery-card-title', '远端节点技能同步状态'));
  if (remoteNodeSkillBusyKey) {
    skillsSec.append(node('div', 'delivery-field-hint', remoteNodeSkillBusyKey.startsWith('sync:')
      ? '正在通过 SSH 原子同步技能并做摘要回检，请稍候…'
      : '正在计算本机与远端节点的技能 SHA-256 摘要…'));
  }
  let hasAnySkillsReport = false;
  const editableSkills = isRemoteNodesEditable() && !intakeSaving && !remoteNodeSkillBusyKey;
  for (const item of nodes) {
    const report = remoteNodeSkillResults.get(item.uid);
    if (!report) continue;
    hasAnySkillsReport = true;
    const sCard = node('div', 'remote-probe-card ' + (report.ok ? 'ok' : 'err'));
    const sHead = node('div', 'remote-node-title-row');
    const sum = report.summary || { synced: 0, total: 0, drifted: 0, missingRemote: 0 };
    const driftCount = Number(sum.drifted || 0) + Number(sum.missingRemote || 0);
    sHead.append(
      node('strong', 'mono', report.nodeName || item.name || '未命名节点'),
      node('span', 'intake-access-pill ' + (report.ok ? 'ok' : 'warn'), report.ok ? ('全部一致 ' + sum.synced + '/' + sum.total) : ('待同步 ' + driftCount + ' 项')),
    );
    if (!report.ok && editableSkills) {
      const quickSync = node('button', 'tool-btn', '一键对齐漂移项');
      quickSync.type = 'button';
      quickSync.addEventListener('click', () => { void runRemoteNodeSkillsSync(item); });
      sHead.append(quickSync);
    }
    sCard.append(sHead);
    if (report.error) {
      sCard.append(node('div', 'remote-probe-row err', report.error));
    } else {
      for (const sk of report.skills || []) {
        const isOk = sk.status === 'synced';
        const statusText = sk.status === 'synced'
          ? ('✓ 已同步 · ' + sk.localFileCount + ' 文件 · ' + (sk.localHash || ''))
          : sk.status === 'missing_remote'
            ? ('✕ 远端缺失 · 本机 ' + sk.localFileCount + ' 文件')
            : sk.status === 'missing_local'
              ? '— 本机未安装'
              : ('! 已漂移 · 本机 ' + (sk.localHash || '') + ' (' + sk.localFileCount + ') vs 远端 ' + (sk.remoteHash || '') + ' (' + sk.remoteFileCount + ')');
        const r = node('div', 'remote-probe-row ' + (isOk ? 'ok' : 'err'));
        r.append(node('span', 'mono', sk.skill), node('span', 'remote-probe-detail mono', statusText));
        sCard.append(r);
      }
    }
    skillsSec.append(sCard);
  }
  if (!hasAnySkillsReport && !remoteNodeSkillBusyKey) {
    skillsSec.append(node('div', 'delivery-field-hint', '点击节点卡片上的「检查技能」可对比本机与远端 8 项核心技能（含 bug-to-autotest、autotest-ydk、opentest-deploy 等）的摘要，发现漂移时点「同步技能」即可一键对齐。'));
  }
  frag.append(skillsSec);

  container.replaceChildren(frag);
}

function renderIntakeModalTabs() {
  const isDelivery = intakeActiveTab === 'delivery';
  const isNodes = intakeActiveTab === 'nodes';
  const isIntake = !isDelivery && !isNodes;
  const intakeTabBtn = $('intake-tab-intake');
  const deliveryTabBtn = $('intake-tab-delivery');
  const nodesTabBtn = $('intake-tab-nodes');
  const editorIntake = $('intake-editor-intake');
  const editorDelivery = $('intake-editor-delivery');
  const editorNodes = $('intake-editor-nodes');
  const previewIntake = $('intake-preview-intake');
  const previewDelivery = $('intake-preview-delivery');
  const previewNodes = $('intake-preview-nodes');
  const nodesConfigured = Boolean(remoteNodesConfigData?.configured || snapshot?.remoteNodesConfigured);

  if (nodesTabBtn) {
    nodesTabBtn.hidden = !nodesConfigured;
    setClass(nodesTabBtn, 'active', isNodes);
    if (typeof nodesTabBtn.setAttribute === 'function') nodesTabBtn.setAttribute('aria-selected', String(isNodes));
  }
  if (intakeTabBtn) {
    setClass(intakeTabBtn, 'active', isIntake);
    if (typeof intakeTabBtn.setAttribute === 'function') intakeTabBtn.setAttribute('aria-selected', String(isIntake));
  }
  if (deliveryTabBtn) {
    setClass(deliveryTabBtn, 'active', isDelivery);
    if (typeof deliveryTabBtn.setAttribute === 'function') deliveryTabBtn.setAttribute('aria-selected', String(isDelivery));
  }
  if (editorIntake) editorIntake.hidden = !isIntake;
  if (editorDelivery) editorDelivery.hidden = !isDelivery;
  if (editorNodes) editorNodes.hidden = !isNodes;
  if (previewIntake) previewIntake.hidden = !isIntake;
  if (previewDelivery) previewDelivery.hidden = !isDelivery;
  if (previewNodes) previewNodes.hidden = !isNodes;
}

function setIntakeActiveTab(tab) {
  intakeActiveTab = tab === 'delivery' ? 'delivery' : tab === 'nodes' ? 'nodes' : 'intake';
  if (intakeActiveTab === 'nodes' && !remoteNodesLoaded && !remoteNodesLoading) {
    void loadRemoteNodes(true);
  }
  if (intakeModalOpen) renderIntakeModal();
}

function renderIntakeFooter() {
  const note = $('intake-dirty-note');
  const resetBtn = $('intake-reset-btn');
  const saveBtn = $('intake-save-btn');
  const addRepoBtn = $('intake-add-repo');
  const restoreDefaultBtn = $('delivery-restore-defaults-btn');
  const addNodeBtn = $('remote-nodes-add-btn');
  const refreshIpBtn = $('remote-nodes-refresh-btn');
  const editable = isIntakeEditable();
  const reposDirty = isReposDirty();
  const deliveryDirty = isDeliveryDirty();
  const nodesDirty = isRemoteNodesDirty();
  const dirty = reposDirty || deliveryDirty || nodesDirty;
  const stale = reposDirty && isIntakePreviewStale();
  const localErr = validateAllDraftsLocally();
  const highRisk = reposDirty ? collectHighRiskReasons() : [];

  if (addRepoBtn) addRepoBtn.disabled = !editable || intakeSaving;
  if (restoreDefaultBtn) restoreDefaultBtn.disabled = !editable || intakeSaving;
  if (addNodeBtn) addNodeBtn.disabled = !isRemoteNodesEditable() || intakeSaving;
  if (refreshIpBtn) refreshIpBtn.disabled = remoteNodesLoading || intakeSaving;
  if (resetBtn) resetBtn.disabled = !editable || !dirty || intakeSaving;
  if (saveBtn) {
    saveBtn.disabled = !editable || !dirty || intakeSaving || stale || Boolean(localErr);
    setClass(saveBtn, 'warn', Boolean(editable && dirty && !localErr && !stale && highRisk.length > 0));
    if (intakeSaving) {
      saveBtn.textContent = '保存中…';
    } else if (stale && dirty) {
      saveBtn.textContent = '测算中，稍候保存…';
    } else if (dirty && highRisk.length > 0 && !localErr) {
      saveBtn.textContent = '复核风险并保存…';
    } else {
      saveBtn.textContent = '保存并立即生效';
    }
  }
  if (note) {
    setClass(note, 'dirty', dirty && editable && !localErr);
    setClass(note, 'err', Boolean(localErr));
    if (!intakeConfigData && !remoteNodesConfigData) {
      note.textContent = (intakeConfigLoading || remoteNodesLoading) ? '加载配置中…' : '尚未加载配置';
    } else if (!editable) {
      note.textContent = '当前为只读查看模式（仅限本机 127.0.0.1 修改）';
    } else if (intakeSaving) {
      note.textContent = '正在校验并原子写入本地配置…';
    } else if (localErr) {
      note.textContent = '存在校验错误：' + localErr;
    } else if (stale && dirty) {
      note.textContent = '正在基于最新草稿重算推测计划，避免对着过期数字提交…';
    } else if (dirty && highRisk.length > 0) {
      note.textContent = '有未保存修改 · 命中 ' + highRisk.length + ' 项高风险条件，保存前需二次确认。';
    } else if (dirty && nodesDirty && !reposDirty && !deliveryDirty) {
      note.textContent = '远端节点与局域网 IP 有未保存修改；点击「保存并立即生效」后实时热生效，无需重启服务。';
    } else if (dirty && reposDirty && deliveryDirty) {
      note.textContent = '接单规则与交付策略均有未保存修改；点击「保存并立即生效」后热重载。';
    } else if (dirty && deliveryDirty) {
      note.textContent = '交付策略有未保存修改；点击「保存并立即生效」后将立即同步项目协调者，不中断运行中任务。';
    } else if (dirty) {
      note.textContent = '有未保存修改；点击「保存并立即生效」后热重载，不中断运行中的任务。';
    } else {
      note.textContent = '当前配置已与本地运行规则同步。';
    }
  }
}

function renderIntakeSubmodals() {
  const confirmEl = $('intake-confirm-overlay');
  const confirmBody = $('intake-confirm-body');
  if (confirmEl) {
    confirmEl.hidden = !intakeConfirmOpen;
    if (intakeConfirmOpen && confirmBody) {
      const reasons = collectHighRiskReasons();
      const frag = document.createDocumentFragment();
      const box = node('div', 'intake-risk-box');
      for (const r of reasons) {
        box.append(node('div', '', '• ' + r));
      }
      frag.append(box);
      const newly = Number(intakePreviewData?.wouldNewlyMatchCount || 0);
      const trackedDrop = Number(intakePreviewData?.trackedNoLongerMatchingCount || 0);
      frag.append(node(
        'div',
        'intake-ratchet-note',
        '单向棘轮提醒：保存后热生效并立即触发扫描；' + (newly > 0 ? '新增接手的 ' + newly + ' 条工单入队后不会因收紧规则自动撤回' : '后续已接手跟踪的工单不会因收紧规则自动撤回')
          + (trackedDrop > 0 ? '；当前已有 ' + trackedDrop + ' 条已跟踪工单不再命中新草稿，仍保持继续跟踪。' : '。'),
      ));
      confirmBody.replaceChildren(frag);
    }
  }

  const unsavedEl = $('intake-unsaved-overlay');
  const unsavedDesc = $('intake-unsaved-desc');
  if (unsavedEl) {
    unsavedEl.hidden = !intakeUnsavedAction;
    if (intakeUnsavedAction && unsavedDesc) {
      unsavedDesc.textContent = intakeUnsavedAction.type === 'switchProject'
        ? '切换项目将丢弃当前项目的未保存草稿，不会影响正在运行的自动接单规则。'
        : '关闭窗口将丢弃当前未保存的规则草稿，不会影响正在运行的自动接单规则。';
    }
  }
}

function renderIntakeModal() {
  const backdrop = $('intake-modal-backdrop');
  if (backdrop) backdrop.hidden = !intakeModalOpen;
  if (!intakeModalOpen) return;

  const pollPill = $('intake-poll-pill');
  const projectSelect = $('intake-project-select');
  const projectHint = $('intake-project-hint');
  const deliveryHint = $('delivery-project-hint');

  renderIntakeModalTabs();
  renderIntakeHeaderPills();
  if (pollPill) {
    const interval = Number(intakeConfigData?.pollIntervalMs || 0);
    pollPill.hidden = !interval;
    if (interval) pollPill.textContent = '每 ' + Math.max(1, Math.round(interval / 1000)) + ' 秒扫描';
  }

  const projects = intakeConfigData?.projects || [];
  if (projectSelect) {
    projectSelect.hidden = projects.length <= 1;
    const frag = document.createDocumentFragment();
    for (const p of projects) {
      const opt = node('option', '', p.name);
      opt.value = p.id;
      frag.append(opt);
    }
    projectSelect.replaceChildren(frag);
    if (intakeSelectedProjectId) projectSelect.value = intakeSelectedProjectId;
  }
  const activeProj = currentIntakeProject();
  if (projectHint && activeProj) {
    projectHint.textContent = '项目「' + activeProj.name + '」· 工单按 ①→④ 顺序短路判定（自动跳过 PR），全部满足即进入协调者';
  }
  if (deliveryHint && activeProj) {
    deliveryHint.textContent = '项目「' + activeProj.name + '」· 控制 Worker 完工后的真机攒批触发条件、节点偏好与合单 PR 护栏';
  }

  syncStaleIndicator();
  renderIntakeBanner();
  renderIntakeRepoList();
  if (typeof cpRenderIntakeAdvancedGovernance === 'function') cpRenderIntakeAdvancedGovernance();
  renderIntakePreview();
  renderDeliveryPolicyEditor();
  renderDeliveryPolicyPreview();
  renderRemoteNodesEditor();
  renderRemoteNodesPreview();
  renderIntakeFooter();
  renderIntakeSubmodals();
}

function openIntakeModal(initialTab, preferredProjectId) {
  intakeActiveTab = initialTab === 'delivery' ? 'delivery' : initialTab === 'nodes' ? 'nodes' : 'intake';
  const targetProjectId = preferredProjectId || intakeSelectedProjectId || projectFilter || intakeConfigData?.projects?.[0]?.id || '';
  if (targetProjectId) intakeSelectedProjectId = targetProjectId;
  intakeModalOpen = true;
  intakeConfirmOpen = false;
  intakeUnsavedAction = null;
  if (intakeConfigLoaded && intakeConfigData?.projects?.length) {
    selectIntakeProject(targetProjectId);
  } else {
    renderIntakeModal();
  }
  void loadIntakeRules(true);
  if (snapshot?.remoteNodesConfigured || remoteNodesConfigData?.configured || initialTab === 'nodes') {
    void loadRemoteNodes(true);
  }
}

function forceCloseIntakeModal() {
  intakeModalOpen = false;
  intakeConfirmOpen = false;
  intakeUnsavedAction = null;
  intakePreviewPending = false;
  if (intakePreviewTimer && typeof window.clearTimeout === 'function') {
    window.clearTimeout(intakePreviewTimer);
    intakePreviewTimer = null;
  }
  const backdrop = $('intake-modal-backdrop');
  if (backdrop) backdrop.hidden = true;
  renderIntakeSubmodals();
}

function requestCloseIntakeModal() {
  if (intakeConfirmOpen) {
    intakeConfirmOpen = false;
    renderIntakeSubmodals();
    return;
  }
  if (intakeUnsavedAction) {
    intakeUnsavedAction = null;
    renderIntakeSubmodals();
    return;
  }
  if (isIntakeDirty() && isIntakeEditable()) {
    intakeUnsavedAction = { type: 'close' };
    renderIntakeSubmodals();
    return;
  }
  forceCloseIntakeModal();
}

function requestSwitchIntakeProject(nextProjectId) {
  if (!nextProjectId || nextProjectId === intakeSelectedProjectId) return;
  if (isIntakeDirty() && isIntakeEditable()) {
    const projectSelect = $('intake-project-select');
    if (projectSelect) projectSelect.value = intakeSelectedProjectId;
    intakeUnsavedAction = { type: 'switchProject', projectId: nextProjectId };
    renderIntakeSubmodals();
    return;
  }
  selectIntakeProject(nextProjectId);
}

async function performSaveIntakeRules() {
  if (!isIntakeEditable() || intakeSaving) return;
  intakeConfirmOpen = false;
  renderIntakeSubmodals();
  flushPendingChipInputs();
  if (intakePreviewTimer && typeof window.clearTimeout === 'function') {
    window.clearTimeout(intakePreviewTimer);
    intakePreviewTimer = null;
  }
  intakePreviewPending = false;
  intakePreviewSeq++;
  const reposDirty = isReposDirty();
  const deliveryDirty = isDeliveryDirty();
  const nodesDirty = isRemoteNodesDirty();
  if (!reposDirty && !deliveryDirty && !nodesDirty) return;
  if ((reposDirty || deliveryDirty) && !intakeSelectedProjectId) return;
  const localErr = validateAllDraftsLocally();
  if (localErr) {
    setIntakeBanner('err', localErr);
    renderIntakeFooter();
    return;
  }
  intakeSaving = true;
  setIntakeBanner(null, '');
  renderIntakeFooter();
  try {
    const notes = [];
    if (reposDirty || deliveryDirty) {
      const bodyPayload = { projectId: intakeSelectedProjectId };
      if (reposDirty) bodyPayload.repositories = intakeDraftRepos;
      if (deliveryDirty) bodyPayload.delivery = normalizeDeliveryForSave(intakeDraftDelivery);
      const response = await commandFetch('/api/intake-rules', {
        method: 'PUT',
        body: JSON.stringify(bodyPayload),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(payload?.error || ('保存失败 · HTTP ' + response.status));
      }
      if (payload.project && intakeConfigData && Array.isArray(intakeConfigData.projects)) {
        const idx = intakeConfigData.projects.findIndex(item => item.id === payload.project.id);
        if (idx >= 0) intakeConfigData.projects[idx] = payload.project;
        intakeDraftRepos = cloneJson(payload.project.repositories || []);
        intakeSavedReposJson = JSON.stringify(intakeDraftRepos);
        intakeDraftDelivery = normalizeDeliveryPolicy(payload.project.delivery ?? bodyPayload.delivery);
        intakeSavedDeliveryJson = JSON.stringify(intakeDraftDelivery);
        intakePreviewData = payload.project.preview ? cloneJson(payload.project.preview) : intakePreviewData;
        intakePreviewError = '';
      } else if (deliveryDirty) {
        intakeDraftDelivery = normalizeDeliveryPolicy(bodyPayload.delivery);
        intakeSavedDeliveryJson = JSON.stringify(intakeDraftDelivery);
      }
      notes.push(payload.note || (deliveryDirty && !reposDirty ? '验证与批量 PR 策略已保存并同步项目协调者。' : '接单规则已保存并热生效。'));
    }
    if (nodesDirty) {
      const nodeResponse = await commandFetch('/api/remote-nodes', {
        method: 'PUT',
        body: JSON.stringify(buildRemoteNodesSavePayload()),
      });
      const nodePayload = await nodeResponse.json().catch(() => ({}));
      if (!nodeResponse.ok) {
        throw new Error(nodePayload?.error || ('保存远端节点配置失败 · HTTP ' + nodeResponse.status));
      }
      if (nodePayload.snapshot) {
        applyRemoteNodesSnapshot(nodePayload.snapshot, false);
      } else {
        remoteNodesSavedJson = JSON.stringify(canonicalRemoteNodesDraft(remoteNodesDraft));
      }
      notes.push(nodePayload.note || '远端节点与局域网配置已保存并立即热生效。');
    }
    updateIntakeTriggerBadge();
    const okMsg = notes.join(' ');
    setIntakeBanner('ok', okMsg);
    showToast(okMsg);
    void refresh(true);
  } catch (error) {
    setIntakeBanner('err', error?.message || String(error));
  } finally {
    intakeSaving = false;
    renderIntakeModal();
  }
}

async function saveIntakeRules() {
  if (!isIntakeEditable() || intakeSaving) return;
  flushPendingChipInputs();
  const reposDirty = isReposDirty();
  const deliveryDirty = isDeliveryDirty();
  const nodesDirty = isRemoteNodesDirty();
  if (!reposDirty && !deliveryDirty && !nodesDirty) return;
  if (reposDirty && isIntakePreviewStale()) return;
  const localErr = validateAllDraftsLocally();
  if (localErr) {
    setIntakeBanner('err', localErr);
    renderIntakeFooter();
    return;
  }
  const highRisk = reposDirty ? collectHighRiskReasons() : [];
  if (reposDirty && highRisk.length > 0) {
    intakeConfirmOpen = true;
    renderIntakeSubmodals();
    return;
  }
  await performSaveIntakeRules();
}

function bindEvents() {
  const modePanoramaBtn = $('mode-panorama-btn');
  if (modePanoramaBtn) {
    modePanoramaBtn.addEventListener('click', () => setViewMode('panorama'));
  }

  const modeFocusBtn = $('mode-focus-btn');
  if (modeFocusBtn) {
    modeFocusBtn.addEventListener('click', () => setViewMode('focus'));
  }

  const searchEl = $('search');
  if (searchEl) {
    searchEl.addEventListener('input', () => {
      searchQuery = searchEl.value || '';
      renderOverview();
    });
  }

  const projectEl = $('project-filter');
  if (projectEl) {
    projectEl.addEventListener('change', () => {
      projectFilter = projectEl.value || '';
      renderOverview();
    });
  }

  const archiveBtn = $('toggle-archived');
  if (archiveBtn) {
    archiveBtn.addEventListener('click', () => {
      includeArchived = !includeArchived;
      if (!includeArchived && statusFilter === 'completed') statusFilter = 'all';
      renderOverview();
    });
  }

  const intakeTriggerBtn = $('intake-rules-btn');
  if (intakeTriggerBtn) {
    intakeTriggerBtn.addEventListener('click', () => openIntakeModal('intake'));
  }

  const intakeTabIntake = $('intake-tab-intake');
  if (intakeTabIntake) {
    intakeTabIntake.addEventListener('click', () => setIntakeActiveTab('intake'));
  }

  const intakeTabDelivery = $('intake-tab-delivery');
  if (intakeTabDelivery) {
    intakeTabDelivery.addEventListener('click', () => setIntakeActiveTab('delivery'));
  }

  const intakeTabNodes = $('intake-tab-nodes');
  if (intakeTabNodes) {
    intakeTabNodes.addEventListener('click', () => setIntakeActiveTab('nodes'));
  }

  const remoteNodesRefreshBtn = $('remote-nodes-refresh-btn');
  if (remoteNodesRefreshBtn) {
    remoteNodesRefreshBtn.addEventListener('click', () => {
      void loadRemoteNodes(true).then(() => showToast('已刷新本机局域网 IP 列表'));
    });
  }

  const remoteNodesAddBtn = $('remote-nodes-add-btn');
  if (remoteNodesAddBtn) {
    remoteNodesAddBtn.addEventListener('click', () => {
      if (!isRemoteNodesEditable() || intakeSaving) return;
      const newItem = normalizeRemoteNodeDraftItem({ isNew: true, name: '', sshTarget: '', host: '' });
      remoteNodeUiState.set(newItem.uid, { advOpen: true });
      remoteNodesDraft.nodes.push(newItem);
      onRemoteNodesDraftMutated({ rerenderEditor: true });
    });
  }

  const deliveryRestoreDefaultsBtn = $('delivery-restore-defaults-btn');
  if (deliveryRestoreDefaultsBtn) {
    deliveryRestoreDefaultsBtn.addEventListener('click', () => {
      if (!isIntakeEditable() || intakeSaving) return;
      intakeDraftDelivery = defaultDeliveryPolicy();
      onDeliveryDraftMutated({ rerenderEditor: true });
      showToast('已填充默认推荐交付策略（尚未保存）');
    });
  }

  const intakeCloseBtn = $('intake-modal-close');
  if (intakeCloseBtn) intakeCloseBtn.addEventListener('click', requestCloseIntakeModal);

  const intakeCancelBtn = $('intake-cancel-btn');
  if (intakeCancelBtn) intakeCancelBtn.addEventListener('click', requestCloseIntakeModal);

  const intakeBackdrop = $('intake-modal-backdrop');
  if (intakeBackdrop) {
    intakeBackdrop.addEventListener('click', event => {
      if (event && event.target === intakeBackdrop) requestCloseIntakeModal();
    });
  }

  const intakeProjectSelect = $('intake-project-select');
  if (intakeProjectSelect) {
    intakeProjectSelect.addEventListener('change', () => {
      requestSwitchIntakeProject(intakeProjectSelect.value || '');
    });
  }

  const intakeConfirmCancel = $('intake-confirm-cancel');
  if (intakeConfirmCancel) {
    intakeConfirmCancel.addEventListener('click', () => {
      intakeConfirmOpen = false;
      renderIntakeSubmodals();
    });
  }

  const intakeConfirmProceed = $('intake-confirm-proceed');
  if (intakeConfirmProceed) {
    intakeConfirmProceed.addEventListener('click', () => {
      void performSaveIntakeRules();
    });
  }

  const intakeUnsavedStay = $('intake-unsaved-stay');
  if (intakeUnsavedStay) {
    intakeUnsavedStay.addEventListener('click', () => {
      intakeUnsavedAction = null;
      renderIntakeSubmodals();
    });
  }

  const intakeUnsavedDiscard = $('intake-unsaved-discard');
  if (intakeUnsavedDiscard) {
    intakeUnsavedDiscard.addEventListener('click', () => {
      const pending = intakeUnsavedAction;
      intakeUnsavedAction = null;
      renderIntakeSubmodals();
      if (pending?.type === 'switchProject' && pending.projectId) {
        selectIntakeProject(pending.projectId);
      } else {
        forceCloseIntakeModal();
      }
    });
  }

  const intakeAddRepoBtn = $('intake-add-repo');
  if (intakeAddRepoBtn) {
    intakeAddRepoBtn.addEventListener('click', () => {
      if (!isIntakeEditable()) return;
      flushPendingChipInputs();
      intakeDraftRepos.push(defaultRepositoryConfig());
      onIntakeDraftMutated({ immediatePreview: false });
    });
  }

  const intakeResetBtn = $('intake-reset-btn');
  if (intakeResetBtn) {
    intakeResetBtn.addEventListener('click', () => {
      const project = currentIntakeProject();
      if (project) {
        intakeDraftRepos = cloneJson(project.repositories || []);
        intakeSavedReposJson = JSON.stringify(intakeDraftRepos);
        intakeDraftDelivery = normalizeDeliveryPolicy(project.delivery);
        intakeSavedDeliveryJson = JSON.stringify(intakeDraftDelivery);
        intakePreviewData = project.preview ? cloneJson(project.preview) : null;
        intakePreviewError = '';
      }
      if (remoteNodesConfigData) {
        applyRemoteNodesSnapshot(remoteNodesConfigData, false);
      }
      setIntakeBanner(null, '');
      renderIntakeModal();
      showToast('已还原为当前运行中的配置');
    });
  }

  const intakeRefreshPreviewBtn = $('intake-refresh-preview');
  if (intakeRefreshPreviewBtn) {
    intakeRefreshPreviewBtn.addEventListener('click', () => {
      flushPendingChipInputs();
      void runIntakePreview();
    });
  }

  const intakeSaveBtn = $('intake-save-btn');
  if (intakeSaveBtn) {
    intakeSaveBtn.addEventListener('click', () => {
      void saveIntakeRules();
    });
  }

  const runtimeChip = $('runtime-chip');
  const runtimePopover = $('runtime-popover');
  if (runtimeChip && runtimePopover) {
    runtimeChip.addEventListener('click', event => {
      stopProp(event);
      const willOpen = runtimePopover.hidden;
      runtimePopover.hidden = !willOpen;
      if (typeof runtimeChip.setAttribute === 'function') runtimeChip.setAttribute('aria-expanded', String(willOpen));
      if (willOpen) renderRuntime();
    });
  }

  const closeBtn = $('drawer-close');
  if (closeBtn) closeBtn.addEventListener('click', closeDrawer);

  const backdrop = $('drawer-backdrop');
  if (backdrop) backdrop.addEventListener('click', closeDrawer);

  const idChipBtn = $('task-id');
  if (idChipBtn) {
    idChipBtn.addEventListener('click', () => {
      const fullId = idChipBtn.dataset?.fullId || idChipBtn.textContent || '';
      if (fullId) copyText(fullId, '已复制完整标识：' + fullId);
    });
  }

  const artCloseBtn = $('artifact-close');
  if (artCloseBtn) artCloseBtn.addEventListener('click', closeArtifactSheet);

  const artCopyBtn = $('artifact-copy-path');
  if (artCopyBtn) {
    artCopyBtn.addEventListener('click', () => {
      if (activeArtifactPath) copyText(activeArtifactPath, '已复制产物路径');
    });
  }

  const copyBtn = $('copy');
  if (copyBtn) {
    copyBtn.addEventListener('click', () => {
      const target = drawerTab === 'history' ? $('history')
        : drawerTab === 'diagnostics' ? $('diagnostics')
        : drawerTab === 'meta' ? $('meta-view')
        : drawerTab === 'decision' ? $('decision-view')
        : drawerTab === 'overview' ? $('business-overview')
        : $('output');
      const text = target ? (target.innerText || target.textContent || '') : '';
      copyText(text, '已复制当前可见记录');
    });
  }

  const outputEl = $('output');
  if (outputEl) {
    outputEl.addEventListener('scroll', () => {
      if (programmaticScroll || isSplitResizing || drawerTab !== 'live') return;
      const distanceFromBottom = (outputEl.scrollHeight || 0) - (outputEl.scrollTop || 0) - (outputEl.clientHeight || 0);
      if (distanceFromBottom > 36) {
        if (followingBottom) {
          followingBottom = false;
          updateJumpLatestButton();
        }
      } else if (!followingBottom || unreadLiveCount > 0) {
        followingBottom = true;
        unreadLiveCount = 0;
        updateJumpLatestButton();
      }
    });
  }

  const jumpBtn = $('jump-latest-btn');
  if (jumpBtn) {
    jumpBtn.addEventListener('click', () => scrollOutputToBottom(true));
  }

  if (typeof document.addEventListener === 'function') {
    document.addEventListener('click', event => {
      if (!runtimePopover || runtimePopover.hidden) return;
      const target = event?.target;
      const insidePopover = typeof runtimePopover.contains === 'function' && runtimePopover.contains(target);
      const insideChip = runtimeChip && typeof runtimeChip.contains === 'function' && runtimeChip.contains(target);
      if (!insidePopover && !insideChip) {
        runtimePopover.hidden = true;
        if (runtimeChip && typeof runtimeChip.setAttribute === 'function') runtimeChip.setAttribute('aria-expanded', 'false');
      }
    });

    document.addEventListener('keydown', event => {
      const tag = document.activeElement?.tagName;
      const editing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
      if ((event.metaKey || event.ctrlKey) && String(event.key || '').toLowerCase() === 'k') {
        if (typeof event.preventDefault === 'function') event.preventDefault();
        if (cmdPaletteOpen) closeCommandPalette();
        else openCommandPalette();
        return;
      }
      if (event.key === 'Escape') {
        if (cmdPaletteOpen) {
          closeCommandPalette();
          return;
        }
        if (intakeModalOpen) {
          requestCloseIntakeModal();
          return;
        }
        const artSheet = $('artifact-sheet');
        const focusArtSheet = $('focus-artifact-sheet');
        if ((artSheet && !artSheet.hidden) || (focusArtSheet && !focusArtSheet.hidden)) {
          closeArtifactSheet();
        } else if (runtimePopover && !runtimePopover.hidden) {
          runtimePopover.hidden = true;
          if (runtimeChip && typeof runtimeChip.setAttribute === 'function') runtimeChip.setAttribute('aria-expanded', 'false');
        } else if (selectedEntity) {
          closeDrawer();
        }
        return;
      }
      if (!editing && event.key === '/' && searchEl && typeof searchEl.focus === 'function') {
        if (typeof event.preventDefault === 'function') event.preventDefault();
        searchEl.focus();
      }
    });
  }

  window.addEventListener('hashchange', () => {
    const id = parseDeepLinkDecisionId();
    if (!id) return;
    pendingDeepLinkDecisionId = id;
    if (snapshot) void resolvePendingDeepLink();
  });

  window.addEventListener('beforeunload', () => {
    if (stream) stream.close();
    if (controlStream) controlStream.close();
  });
}

/* ==================== Workspace v3.2: Theme, Resizable Split View, Composer & Side Threads ==================== */

function getViewportWidth() {
  return typeof window !== 'undefined' && typeof window.innerWidth === 'number' && window.innerWidth > 0
    ? window.innerWidth
    : 1440;
}

function isNarrowRailViewport() {
  return getViewportWidth() < 880;
}

function isNarrowRightViewport() {
  return getViewportWidth() < 1200;
}

function clampSplitWidth(value, min, max, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.round(num)));
}

function setCssVar(el, name, value) {
  if (!el || !el.style) return;
  if (typeof el.style.setProperty === 'function') {
    el.style.setProperty(name, value);
  } else {
    el.style[name] = value;
  }
}

function setBodyResizing(active) {
  const body = typeof document !== 'undefined' ? document.body : null;
  if (body && body.classList && typeof body.classList.toggle === 'function') {
    body.classList.toggle('is-resizing', Boolean(active));
  }
}

function pinOutputBottomSilent() {
  const target = $('output');
  if (!target || !followingBottom || drawerTab !== 'live') return;
  programmaticScroll = true;
  target.scrollTop = target.scrollHeight;
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => { programmaticScroll = false; });
  } else {
    programmaticScroll = false;
  }
}

function loadSplitPrefs() {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    const raw = window.localStorage.getItem(SPLIT_STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return;
    splitPrefs.rail = clampSplitWidth(parsed.rail, SPLIT_CONSTRAINTS.rail.min, SPLIT_CONSTRAINTS.rail.max, SPLIT_CONSTRAINTS.rail.defaultWidth);
    splitPrefs.right = clampSplitWidth(parsed.right, SPLIT_CONSTRAINTS.right.min, SPLIT_CONSTRAINTS.right.max, SPLIT_CONSTRAINTS.right.defaultWidth);
    splitPrefs.focusQueue = clampSplitWidth(parsed.focusQueue, SPLIT_CONSTRAINTS.focusQueue.min, SPLIT_CONSTRAINTS.focusQueue.max, SPLIT_CONSTRAINTS.focusQueue.defaultWidth);
  } catch {}
}

function saveSplitPrefs() {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    window.localStorage.setItem(SPLIT_STORAGE_KEY, JSON.stringify({
      rail: Math.round(splitPrefs.rail),
      right: Math.round(splitPrefs.right),
      focusQueue: Math.round(splitPrefs.focusQueue),
    }));
  } catch {}
}

function computeSplitLayout(viewportWidth) {
  const state = deriveWorkbenchState(viewportWidth);
  const { vw, narrowRail, narrowRight, narrowFocusQueue, workspaceMode, railVisible, drawerVisible } = state;
  const isFocus = viewMode === 'focus';
  const railDocked = workspaceMode !== 'focus_zero' && workspaceMode !== 'focus_queue' && railVisible && !narrowRail;
  const focusQueueDocked = workspaceMode === 'focus_queue' && railVisible && !narrowFocusQueue;
  const rightDocked = drawerVisible && rightInspectorOpen && !narrowRight;

  let effRail = railDocked ? clampSplitWidth(splitPrefs.rail, SPLIT_CONSTRAINTS.rail.min, SPLIT_CONSTRAINTS.rail.max, SPLIT_CONSTRAINTS.rail.defaultWidth) : 0;
  let effRight = rightDocked ? clampSplitWidth(splitPrefs.right, SPLIT_CONSTRAINTS.right.min, SPLIT_CONSTRAINTS.right.max, SPLIT_CONSTRAINTS.right.defaultWidth) : 0;
  let effFocusQ = focusQueueDocked ? clampSplitWidth(splitPrefs.focusQueue, SPLIT_CONSTRAINTS.focusQueue.min, SPLIT_CONSTRAINTS.focusQueue.max, SPLIT_CONSTRAINTS.focusQueue.defaultWidth) : 0;

  const sashPx = (railDocked ? 1 : 0) + (focusQueueDocked ? 1 : 0) + (rightDocked ? 1 : 0);
  let centerW;

  if (isFocus) {
    centerW = vw - effFocusQ - sashPx;
    if (centerW < SPLIT_CONSTRAINTS.centerMin) {
      const deficit = SPLIT_CONSTRAINTS.centerMin - centerW;
      if (focusQueueDocked && effFocusQ > SPLIT_CONSTRAINTS.focusQueue.min) {
        const cutQ = Math.min(deficit, effFocusQ - SPLIT_CONSTRAINTS.focusQueue.min);
        effFocusQ -= cutQ;
      }
      centerW = vw - effFocusQ - sashPx;
    }
  } else {
    centerW = vw - effRail - effRight - sashPx;
    if (centerW < SPLIT_CONSTRAINTS.centerMin) {
      let deficit = SPLIT_CONSTRAINTS.centerMin - centerW;
      if (rightDocked && effRight > SPLIT_CONSTRAINTS.right.min) {
        const cutRight = Math.min(deficit, effRight - SPLIT_CONSTRAINTS.right.min);
        effRight -= cutRight;
        deficit -= cutRight;
      }
      if (deficit > 0 && railDocked && effRail > SPLIT_CONSTRAINTS.rail.min) {
        const cutRail = Math.min(deficit, effRail - SPLIT_CONSTRAINTS.rail.min);
        effRail -= cutRail;
        deficit -= cutRail;
      }
      centerW = vw - effRail - effRight - sashPx;
    }
  }

  return {
    vw,
    narrowRail,
    narrowRight,
    narrowFocusQueue,
    railOpen: railVisible,
    isFocus,
    drawerVisible,
    railDocked,
    rightDocked,
    focusQueueDocked,
    rail: Math.round(effRail),
    right: Math.round(effRight),
    focusQueue: Math.round(effFocusQ),
    center: Math.round(centerW),
  };
}

function maxAllowedSplitWidth(kind) {
  const spec = SPLIT_CONSTRAINTS[kind];
  const layout = computeSplitLayout();
  let otherDocked = 0;
  let sashPx = 1;
  if (kind === 'rail') {
    if (!layout.isFocus && layout.rightDocked) { otherDocked = layout.right; sashPx = 2; }
  } else if (kind === 'right') {
    if (layout.railDocked) { otherDocked = layout.rail; sashPx = 2; }
  } else if (kind === 'focusQueue') {
    otherDocked = 0;
    sashPx = 1;
  }
  const available = layout.vw - SPLIT_CONSTRAINTS.centerMin - otherDocked - sashPx;
  return Math.min(spec.max, Math.max(spec.min, Math.floor(available)));
}

function updateSashAriaAndHud(sashId, hudId, kind, width, visible, liveMax) {
  const sash = $(sashId);
  if (!sash) return;
  const spec = SPLIT_CONSTRAINTS[kind];
  sash.hidden = !visible;
  if (typeof sash.setAttribute === 'function') {
    sash.setAttribute('aria-valuemin', String(spec.min));
    sash.setAttribute('aria-valuemax', String(liveMax ?? spec.max));
    sash.setAttribute('aria-valuenow', String(width));
  }
  const hud = $(hudId);
  if (hud && !sash.classList?.contains?.('snap-collapse')) {
    hud.textContent = width + 'px';
  }
}

function buildSplitSashNode(id, hudId, kind, controlsId) {
  const spec = SPLIT_CONSTRAINTS[kind];
  const el = node('div', 'split-sash');
  el.id = id;
  el.title = '拖拽调整宽度 · 拖过下限收起 · 双击复原默认';
  el.setAttribute('role', 'separator');
  el.setAttribute('aria-orientation', 'vertical');
  el.setAttribute('aria-label', '调整' + spec.label + '宽度');
  el.setAttribute('aria-controls', controlsId);
  el.setAttribute('aria-valuemin', String(spec.min));
  el.setAttribute('aria-valuemax', String(spec.max));
  el.setAttribute('aria-valuenow', String(splitPrefs[kind]));
  el.setAttribute('tabindex', '0');
  const hud = node('span', 'split-sash-hud tnum', splitPrefs[kind] + 'px');
  hud.id = hudId;
  hud.setAttribute('aria-hidden', 'true');
  el.append(hud);
  return el;
}

function setFocusQueueOpen(open) {
  focusQueueUserOpen = Boolean(open);
  syncWorkspacePanes();
}

function resetSplitPaneWidth(kind) {
  const spec = SPLIT_CONSTRAINTS[kind];
  if (!spec) return;
  splitPrefs[kind] = spec.defaultWidth;
  saveSplitPrefs();
  syncWorkspacePanes();
  showToast('已复原' + spec.label + '默认宽度 (' + spec.defaultWidth + 'px)');
}

function collapseSplitPane(kind, moveFocusToToggle) {
  if (kind === 'rail') {
    railUserOpen = false;
    reconcileWorkbenchShell();
    if (moveFocusToToggle) {
      const btn = $('rail-toggle-btn');
      if (btn && typeof btn.focus === 'function') btn.focus();
    }
    showToast('已收起左侧任务轨，可点击 ☰ 重新展开');
  } else if (kind === 'right') {
    setRightInspector(rightInspectorTab, false);
    if (moveFocusToToggle) {
      const btn = $('right-insp-toggle-btn');
      if (btn && typeof btn.focus === 'function') btn.focus();
    }
    showToast('已收起右侧检视栏，可点击 ◫ 或 旁支 重新展开');
  } else if (kind === 'focusQueue') {
    setFocusQueueOpen(false);
    if (moveFocusToToggle) {
      const btn = $('focus-queue-restore-btn') || $('rail-toggle-btn');
      if (btn && typeof btn.focus === 'function') btn.focus();
    }
    showToast('已收起待拍板队列，可点击 ☰ 或「展开待拍板队列」恢复');
  }
}

function resolveSplitSashKind(baseKind) {
  if (baseKind === 'rail' && viewMode === 'focus') return 'focusQueue';
  return baseKind;
}

function bindSplitSash(sashEl, baseKind) {
  if (!sashEl || sashEl.__splitSashBound) return;
  sashEl.__splitSashBound = true;

  sashEl.addEventListener('pointerdown', event => {
    if (!event) return;
    if (event.pointerType === 'mouse' && typeof event.button === 'number' && event.button !== 0) return;
    if (typeof event.preventDefault === 'function') event.preventDefault();

    const kind = resolveSplitSashKind(baseKind);
    const spec = SPLIT_CONSTRAINTS[kind];
    const direction = kind === 'right' ? -1 : 1;
    const paneId = baseKind === 'rail' ? 'rail' : 'right-inspector';
    const hudId = baseKind === 'rail' ? 'rail-sash-hud' : 'right-inspector-sash-hud';
    const paneEl = $(paneId);
    const hudEl = $(hudId);
    const pointerId = event.pointerId;
    const startX = typeof event.clientX === 'number' ? event.clientX : 0;
    const startPref = splitPrefs[kind];
    const startEff = splitEffective[kind] || startPref;
    const wasFollowing = followingBottom && drawerTab === 'live';

    let rafId = 0;
    let latestRaw = startEff;
    let lastClamped = startEff;
    let moved = false;
    let willCollapse = false;
    let finished = false;
    let captured = false;

    isSplitResizing = true;
    setBodyResizing(true);
    setClass(sashEl, 'dragging', true);
    if (typeof sashEl.setPointerCapture === 'function' && pointerId !== undefined) {
      try {
        sashEl.setPointerCapture(pointerId);
        captured = true;
      } catch {}
    }

    const root = typeof document !== 'undefined' ? document.documentElement : null;
    const flushFrame = () => {
      rafId = 0;
      const cap = maxAllowedSplitWidth(kind);
      willCollapse = latestRaw < spec.snapCollapse;
      lastClamped = clampSplitWidth(latestRaw, spec.min, cap, spec.defaultWidth);

      setClass(sashEl, 'snap-collapse', willCollapse);
      if (paneEl) setClass(paneEl, 'snap-collapse-preview', willCollapse);

      if (willCollapse) {
        if (hudEl) hudEl.textContent = '松手收起';
      } else {
        splitEffective[kind] = lastClamped;
        setCssVar(root, spec.cssVar, lastClamped + 'px');
        if (typeof sashEl.setAttribute === 'function') {
          sashEl.setAttribute('aria-valuenow', String(lastClamped));
          sashEl.setAttribute('aria-valuemax', String(cap));
        }
        if (hudEl) hudEl.textContent = lastClamped + 'px';
      }

      if (wasFollowing) pinOutputBottomSilent();
    };

    const onMove = moveEvent => {
      if (finished || !moveEvent) return;
      if (pointerId !== undefined && moveEvent.pointerId !== undefined && moveEvent.pointerId !== pointerId) return;
      const cx = typeof moveEvent.clientX === 'number' ? moveEvent.clientX : startX;
      if (!moved && Math.abs(cx - startX) < 1) return;
      moved = true;
      latestRaw = startEff + (cx - startX) * direction;
      if (typeof requestAnimationFrame === 'function') {
        if (!rafId) rafId = requestAnimationFrame(flushFrame);
      } else {
        flushFrame();
      }
    };

    const cleanup = (cancelled) => {
      if (finished) return;
      finished = true;
      if (rafId && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId);
        rafId = 0;
        if (!cancelled && moved) flushFrame();
      }
      setClass(sashEl, 'dragging', false);
      setClass(sashEl, 'snap-collapse', false);
      if (paneEl) setClass(paneEl, 'snap-collapse-preview', false);
      setBodyResizing(false);

      if (typeof sashEl.removeEventListener === 'function') {
        sashEl.removeEventListener('pointermove', onMove);
        sashEl.removeEventListener('pointerup', onUp);
        sashEl.removeEventListener('pointercancel', onCancel);
        sashEl.removeEventListener('lostpointercapture', onLostCapture);
      }
      if (!captured && typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onCancel);
      }
      if (captured && typeof sashEl.releasePointerCapture === 'function' && pointerId !== undefined) {
        try {
          if (typeof sashEl.hasPointerCapture !== 'function' || sashEl.hasPointerCapture(pointerId)) {
            sashEl.releasePointerCapture(pointerId);
          }
        } catch {}
      }

      if (cancelled || !moved) {
        splitPrefs[kind] = startPref;
        reconcileWorkbenchShell();
      } else if (willCollapse) {
        splitPrefs[kind] = startPref;
        collapseSplitPane(kind, false);
      } else {
        splitPrefs[kind] = lastClamped;
        saveSplitPrefs();
        reconcileWorkbenchShell();
      }

      if (wasFollowing) pinOutputBottomSilent();
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => { isSplitResizing = false; });
      } else {
        isSplitResizing = false;
      }
    };

    const onUp = upEvent => {
      if (pointerId !== undefined && upEvent?.pointerId !== undefined && upEvent.pointerId !== pointerId) return;
      cleanup(false);
    };
    const onCancel = cancelEvent => {
      if (pointerId !== undefined && cancelEvent?.pointerId !== undefined && cancelEvent.pointerId !== pointerId) return;
      cleanup(true);
    };
    const onLostCapture = () => cleanup(false);

    sashEl.addEventListener('pointermove', onMove);
    sashEl.addEventListener('pointerup', onUp);
    sashEl.addEventListener('pointercancel', onCancel);
    sashEl.addEventListener('lostpointercapture', onLostCapture);
    if (!captured && typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onCancel);
    }
  });

  sashEl.addEventListener('dblclick', event => {
    if (event && typeof event.preventDefault === 'function') event.preventDefault();
    resetSplitPaneWidth(resolveSplitSashKind(baseKind));
  });

  sashEl.addEventListener('keydown', event => {
    if (!event) return;
    const kind = resolveSplitSashKind(baseKind);
    const spec = SPLIT_CONSTRAINTS[kind];
    const direction = kind === 'right' ? -1 : 1;
    const key = event.key;
    const cap = maxAllowedSplitWidth(kind);
    const cur = splitEffective[kind] || splitPrefs[kind];
    const step = event.shiftKey ? 48 : 16;
    let next = null;

    if (key === 'ArrowLeft') next = cur - step * direction;
    else if (key === 'ArrowRight') next = cur + step * direction;
    else if (key === 'Home') next = spec.min;
    else if (key === 'End') next = cap;
    else if (key === 'Enter') {
      if (typeof event.preventDefault === 'function') event.preventDefault();
      collapseSplitPane(kind, true);
      return;
    } else if (key === '0' || key === 'Backspace') {
      if (typeof event.preventDefault === 'function') event.preventDefault();
      resetSplitPaneWidth(kind);
      return;
    }

    if (next !== null) {
      if (typeof event.preventDefault === 'function') event.preventDefault();
      const clamped = clampSplitWidth(next, spec.min, cap, spec.defaultWidth);
      splitPrefs[kind] = clamped;
      saveSplitPrefs();
      reconcileWorkbenchShell();
    }
  });
}

function currentScopeKey(target) {
  const t = target || resolveDrawerTarget();
  if (!t) return '';
  return t.kind === 'business' ? 'biz:' + t.biz.id : 'actor:' + t.actor.id;
}

function applyTheme(mode) {
  themePreference = mode === 'dark' || mode === 'light' ? mode : 'system';
  const root = typeof document !== 'undefined' ? document.documentElement : null;
  if (root && root.dataset) {
    if (themePreference === 'system') delete root.dataset.theme;
    else root.dataset.theme = themePreference;
  }
  const btn = $('theme-toggle-btn');
  if (btn) {
    btn.textContent = themePreference === 'dark' ? '☾' : themePreference === 'light' ? '☀' : '◐';
    btn.title = themePreference === 'dark' ? '当前：暗夜（点击切浅雾）'
      : themePreference === 'light' ? '当前：浅雾（点击跟随系统）'
      : '当前：跟随系统/浏览器（点击切暗夜）';
  }
}

function initTheme() {
  let saved = 'system';
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      saved = window.localStorage.getItem('agent-loop-theme') || 'system';
    }
  } catch {}
  applyTheme(saved);
}

function cycleTheme() {
  const next = themePreference === 'system' ? 'dark' : themePreference === 'dark' ? 'light' : 'system';
  applyTheme(next);
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      if (next === 'system') window.localStorage.removeItem('agent-loop-theme');
      else window.localStorage.setItem('agent-loop-theme', next);
    }
  } catch {}
  showToast(next === 'system' ? '外观已设为跟随系统/浏览器' : next === 'dark' ? '外观已切换为暗夜' : '外观已切换为浅雾');
}

function reconcileWorkbenchShell() {
  if (
    snapshot
    && selectedEntity
    && !resolveDrawerTarget()
    && !(detailLoading && selectedEntity.kind === 'actor' && selectedId === selectedEntity.id)
  ) {
    selectedEntity = null;
  }

  const state = deriveWorkbenchState();
  const layout = computeSplitLayout();
  const rail = $('rail');
  const right = $('right-inspector');
  const focusQueue = $('focus-queue-col');
  const focusPane = $('focus-inbox-pane');
  const emptyWorkspace = $('workspace-empty');
  const workspace = $('workspace');
  const drawer = $('inspector-drawer');
  const backdrop = $('drawer-backdrop');
  const railPanoramaBody = $('rail-panorama-body');
  const railFocusBody = $('rail-focus-body');
  const primaryPane = $('primary-pane');
  const controlBar = $('control-bar') || (typeof document.querySelector === 'function' ? document.querySelector('.control-bar') : null);
  const scrim = $('shell-scrim');
  const root = typeof document !== 'undefined' ? document.documentElement : null;
  const shouldPreserveFollow = followingBottom && drawerTab === 'live';

  splitEffective.rail = layout.rail;
  splitEffective.right = layout.right;
  splitEffective.focusQueue = layout.focusQueue;
  splitEffective.center = layout.center;

  if (layout.railDocked) setCssVar(root, SPLIT_CONSTRAINTS.rail.cssVar, layout.rail + 'px');
  if (layout.rightDocked) setCssVar(root, SPLIT_CONSTRAINTS.right.cssVar, layout.right + 'px');
  if (layout.focusQueueDocked) setCssVar(root, SPLIT_CONSTRAINTS.focusQueue.cssVar, layout.focusQueue + 'px');

  if (focusPane) focusPane.hidden = !state.focusPaneVisible;
  if (emptyWorkspace) emptyWorkspace.hidden = !state.emptyWorkspaceVisible;
  if (drawer) {
    drawer.hidden = !state.drawerVisible;
    setClass(drawer, 'closed', !state.drawerVisible);
  }
  setClass(workspace, 'drawer-open', state.drawerVisible);
  setClass(backdrop, 'open', state.drawerVisible);

  if (railPanoramaBody) railPanoramaBody.hidden = state.railPersonality !== 'panorama';
  if (railFocusBody) railFocusBody.hidden = state.railPersonality !== 'focus_queue';
  if (primaryPane) primaryPane.hidden = viewMode === 'focus';
  if (controlBar) controlBar.hidden = viewMode === 'focus';

  if (rail) {
    setClass(rail, 'is-focus-mode', state.workspaceMode === 'focus_queue');
    setClass(rail, 'floating', layout.narrowRail);
    setClass(rail, 'collapsed', !state.railVisible);
  }
  if (right) {
    setClass(right, 'floating', layout.narrowRight);
    setClass(right, 'closed', !rightInspectorOpen);
  }
  if (focusQueue) {
    setClass(focusQueue, 'collapsed', state.workspaceMode === 'focus_queue' ? !state.railVisible : true);
    setClass(focusQueue, 'narrow-fallback', layout.narrowFocusQueue);
  }

  const railMax = Math.min(
    SPLIT_CONSTRAINTS.rail.max,
    Math.max(
      SPLIT_CONSTRAINTS.rail.min,
      layout.vw - SPLIT_CONSTRAINTS.centerMin - (layout.rightDocked ? layout.right : 0) - (layout.rightDocked ? 2 : 1),
    ),
  );
  const rightMax = Math.min(
    SPLIT_CONSTRAINTS.right.max,
    Math.max(
      SPLIT_CONSTRAINTS.right.min,
      layout.vw - SPLIT_CONSTRAINTS.centerMin - (layout.railDocked ? layout.rail : 0) - (layout.railDocked ? 2 : 1),
    ),
  );
  const focusQMax = Math.min(
    SPLIT_CONSTRAINTS.focusQueue.max,
    Math.max(
      SPLIT_CONSTRAINTS.focusQueue.min,
      layout.vw - SPLIT_CONSTRAINTS.centerMin - 1,
    ),
  );

  const railSash = $('rail-sash');
  if (state.workspaceMode === 'focus_queue') {
    if (railSash && typeof railSash.setAttribute === 'function') {
      railSash.setAttribute('aria-controls', 'focus-queue-col');
      railSash.setAttribute('aria-label', '调整待拍板队列宽度');
    }
    updateSashAriaAndHud('rail-sash', 'rail-sash-hud', 'focusQueue', layout.focusQueue || splitPrefs.focusQueue, layout.focusQueueDocked, focusQMax);
  } else {
    if (railSash && typeof railSash.setAttribute === 'function') {
      railSash.setAttribute('aria-controls', 'rail');
      railSash.setAttribute('aria-label', '调整左侧栏宽度');
    }
    updateSashAriaAndHud('rail-sash', 'rail-sash-hud', 'rail', layout.rail || splitPrefs.rail, layout.railDocked, railMax);
  }
  updateSashAriaAndHud('right-inspector-sash', 'right-inspector-sash-hud', 'right', layout.right || splitPrefs.right, layout.rightDocked, rightMax);

  const toggleBtn = $('rail-toggle-btn');
  if (toggleBtn) {
    setClass(toggleBtn, 'active', state.railVisible);
    if (typeof toggleBtn.setAttribute === 'function') toggleBtn.setAttribute('aria-expanded', String(state.railVisible));
    toggleBtn.title = state.workspaceMode === 'focus_zero' ? '队列已清零，点击展开全景态势' : '展开或收起侧边栏';
  }
  const restoreFocusQBtn = $('focus-queue-restore-btn');
  if (restoreFocusQBtn) restoreFocusQBtn.hidden = state.railVisible || state.workspaceMode !== 'focus_queue';

  const sideBtn = $('side-toggle-btn');
  if (sideBtn) setClass(sideBtn, 'active', rightInspectorOpen && rightInspectorTab === 'side');
  const inspBtn = $('right-insp-toggle-btn');
  if (inspBtn) setClass(inspBtn, 'active', rightInspectorOpen && rightInspectorTab !== 'side');

  if (scrim) {
    const showScrim = (layout.narrowRail && state.railVisible) || (layout.narrowRight && rightInspectorOpen && state.drawerVisible);
    scrim.hidden = !showScrim;
  }

  if (shouldPreserveFollow) pinOutputBottomSilent();
}

function syncWorkspacePanes() {
  reconcileWorkbenchShell();
}

function setRightInspector(tab, open) {
  if (tab === 'steps' || tab === 'file' || tab === 'side' || tab === 'info') rightInspectorTab = tab;
  if (typeof open === 'boolean') rightInspectorOpen = open;

  const tabs = ['steps', 'file', 'side', 'info'];
  for (const key of tabs) {
    const btn = $('rinsp-tab-' + key);
    const panel = $('rinsp-panel-' + key);
    const active = rightInspectorTab === key;
    if (btn) {
      setClass(btn, 'active', active);
      if (typeof btn.setAttribute === 'function') btn.setAttribute('aria-selected', String(active));
    }
    if (panel) panel.hidden = !active;
  }
  syncWorkspacePanes();

  if (rightInspectorOpen && rightInspectorTab === 'steps') {
    if (typeof cpRenderRightStepsPanel === 'function') cpRenderRightStepsPanel(resolveDrawerTarget());
  }
  if (rightInspectorOpen && rightInspectorTab === 'file') {
    if (typeof cpRenderStartupSnapshot === 'function') cpRenderStartupSnapshot(resolveDrawerTarget());
  }
  if (rightInspectorOpen && rightInspectorTab === 'side') {
    const scope = currentScopeKey();
    if (scope && (!sideThreadsLoadedScopes.has(scope) || sideScopeHasRunning(scope))) {
      void loadSideThreads(scope);
    }
    renderSideThreadPane();
  }
}

function tryParseJsonFragment(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed.startsWith('{')) return null;
  try { return JSON.parse(trimmed); } catch { return null; }
}

function extractJsonStringField(raw, key) {
  const re = new RegExp('"' + key + '"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)"');
  const m = re.exec(raw);
  if (m) {
    try { return JSON.parse('"' + m[1] + '"'); } catch { return m[1]; }
  }
  const partialRe = new RegExp('"' + key + '"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)$');
  const pm = partialRe.exec(raw);
  if (!pm) return '';
  const chunk = pm[1]
    .replace(/\r?\n?…\s*$/, '')
    .replace(/\\u[0-9a-fA-F]{0,3}$/, '')
    .replace(/\\+$/, s => (s.length % 2 === 1 ? s.slice(0, -1) : s));
  try {
    const decoded = JSON.parse('"' + chunk + '"');
    return decoded ? decoded + '\n\n…（内容已截断）' : '';
  } catch {
    return chunk ? chunk + '\n\n…（内容已截断）' : '';
  }
}

function extractJsonNumberField(raw, key) {
  const re = new RegExp('"' + key + '"\\s*:\\s*(\\d+)');
  const m = re.exec(raw);
  return m ? Number(m[1]) : null;
}

function clipSingleLine(text, maxLen) {
  const line = String(text || '').replace(/\s+/g, ' ').trim();
  if (!line) return '';
  return line.length > maxLen ? line.slice(0, maxLen) + '…' : line;
}

function resolveWorkerDisplay(workerId) {
  const actor = taskMap().get(workerId) || null;
  const biz = businessForWorker(workerId);
  const ref = displayRefKey(biz) || displayRefKey(actor);
  const shortId = formatShortId(workerId);
  const label = ref ? (ref + ' 执行者') : (actor ? compactTargetLabel(actor, shortId) : ('Worker ' + shortId));
  return { actor, biz, ref, shortId, label };
}

function translateWorkerStatusLine(body) {
  const first = clipSingleLine((String(body || '').split('\n').find(l => l.trim()) || ''), 140);
  if (/Tool execution failed or was interrupted before turn completed/i.test(first)) {
    return '工具执行失败或回合被中断';
  }
  if (/confirmed interrupted/i.test(first)) return '上轮执行已确认中断';
  if (/completed/i.test(first) && first.length < 48) return '回合已结束（待核查交付）';
  return first || '状态已更新';
}

function parseSystemInputMessage(rawText) {
  const text = String(rawText || '').trim();
  if (!text) return { badge: '系统输入', tone: '', title: '（空消息）', raw: text };

  const issueMatch = /^GitHub Issue facts as data\.[^\n]*\n([\s\S]+)$/.exec(text);
  if (issueMatch) {
    const jsonStr = issueMatch[1];
    const data = tryParseJsonFragment(jsonStr);
    const num = data?.number ?? extractJsonNumberField(jsonStr, 'number');
    const title = data?.title ?? extractJsonStringField(jsonStr, 'title');
    const repo = data?.repository ?? extractJsonStringField(jsonStr, 'repository');
    const url = data?.url ?? extractJsonStringField(jsonStr, 'url');
    const state = data?.state ?? extractJsonStringField(jsonStr, 'state');
    const body = data?.body ?? extractJsonStringField(jsonStr, 'body');
    const assignees = Array.isArray(data?.assignees)
      ? data.assignees.map(a => (typeof a === 'string' ? a : (a?.login || a?.name || ''))).filter(Boolean)
      : [];
    const labels = Array.isArray(data?.labels)
      ? data.labels.map(l => (typeof l === 'string' ? l : (l?.name || ''))).filter(Boolean)
      : [];
    const meta = [
      repo,
      state,
      assignees.length ? assignees.map(a => '@' + a).join(' ') : '',
      ...labels.slice(0, 4),
    ].filter(Boolean);
    return {
      badge: 'GitHub 工单',
      tone: 'info',
      title: (num ? '#' + num + ' ' : '') + (title || '工单同步'),
      meta,
      url,
      markdown: body || '',
      raw: text,
      rawPretty: data ? JSON.stringify(data, null, 2) : jsonStr,
    };
  }

  const commentMatch = /^GitHub comment as data\.[^\n]*\n([\s\S]+)$/.exec(text);
  if (commentMatch) {
    const jsonStr = commentMatch[1];
    const data = tryParseJsonFragment(jsonStr);
    const url = data?.url ?? extractJsonStringField(jsonStr, 'url');
    const urlNum = /\/issues\/(\d+)/.exec(String(url || ''));
    const num = data?.number ?? data?.issueNumber ?? (urlNum ? Number(urlNum[1]) : null);
    const rawAuthor = data?.author ?? data?.user ?? extractJsonStringField(jsonStr, 'author');
    const author = typeof rawAuthor === 'string' ? rawAuthor : (rawAuthor?.login || rawAuthor?.name || '');
    const repo = data?.repository ?? extractJsonStringField(jsonStr, 'repository');
    const body = data?.body ?? extractJsonStringField(jsonStr, 'body');
    const preview = clipSingleLine(body, 96);
    const meta = [repo, author ? '@' + author : '', num ? '#' + num : ''].filter(Boolean);
    return {
      badge: 'GitHub 评论',
      tone: 'info',
      title: (num ? '#' + num + ' ' : '') + (author ? author + '：' : '') + (preview || '新评论'),
      meta,
      url,
      markdown: body || '',
      raw: text,
      rawPretty: data ? JSON.stringify(data, null, 2) : jsonStr,
    };
  }

  const workerMatch = /^Worker\s+([0-9a-f-]{8,})\s+([a-z_]+)\.?([^\n]*)(?:\n([\s\S]*))?$/i.exec(text);
  if (workerMatch) {
    const workerId = workerMatch[1];
    const category = workerMatch[2].toLowerCase();
    const body = String(workerMatch[4] || '').trim();
    const info = resolveWorkerDisplay(workerId);
    const catLabels = {
      execution_status: '状态回报',
      question: 'Worker 提问',
      native_request: '权限请求',
      message: 'Worker 消息',
      completion: '完工汇报',
    };
    const isWarn = /failed|interrupted|error|blocked/i.test(body) || category === 'native_request';
    const summary = category === 'execution_status' ? translateWorkerStatusLine(body) : clipSingleLine(body, 110);
    return {
      badge: catLabels[category] || 'Worker 回报',
      tone: isWarn ? 'warn' : (category === 'completion' ? 'ok' : ''),
      title: info.label + ' · ' + (summary || category),
      meta: ['ID ' + info.shortId, info.biz ? clipSingleLine(displayShortTitle(info.biz), 60) : ''].filter(Boolean),
      jumpActorId: info.actor ? info.actor.id : null,
      markdown: body || text,
      raw: text,
    };
  }

  const decMatch = /^Decision resolved \(([^)]+)\)\.\n([\s\S]+)$/.exec(text);
  if (decMatch) {
    const kv = [];
    let title = '';
    let action = '';
    const keyLabels = {
      title: '标题',
      action: '结论',
      option: '选项',
      note: '说明',
      channel: '渠道',
      actor: '操作人',
      businessTaskId: '业务任务',
      decisionId: '决策 ID',
      version: '版本',
    };
    for (const line of decMatch[2].split('\n')) {
      const sep = line.indexOf(': ');
      const candidateKey = sep > 0 ? line.slice(0, sep).trim() : '';
      if (sep > 0 && /^[a-zA-Z0-9_]+$/.test(candidateKey)) {
        const k = candidateKey;
        const v = line.slice(sep + 2).trim();
        if (k === 'title') title = v;
        if (k === 'action') action = v;
        kv.push([keyLabels[k] || k, k === 'action' ? (decisionActionLabel(v) || v) : v]);
      } else if (kv.length > 0) {
        kv[kv.length - 1][1] += '\n' + line;
      }
    }
    const actionLabel = action ? decisionActionLabel(action) : '';
    return {
      badge: '决策回执',
      tone: 'ok',
      title: (title || decMatch[1]) + (actionLabel ? ' · ' + actionLabel : ''),
      kv,
      raw: text,
    };
  }

  if (/^The previous execution was confirmed interrupted\./i.test(text)) {
    return {
      badge: '重启恢复',
      tone: 'warn',
      title: '已确认上轮执行中断，核对现场后继续推进',
      markdown: text,
      raw: text,
    };
  }

  if (text.startsWith('唤醒通知：')) {
    const rest = text.slice(5).trim();
    return {
      badge: '唤醒通知',
      tone: '',
      title: clipSingleLine(rest, 110),
      markdown: rest,
      raw: text,
    };
  }

  const bracketMatch = /^【([^】]{2,20})】\s*([\s\S]+)$/.exec(text);
  if (bracketMatch) {
    const tag = bracketMatch[1].split(/[\/｜|]/)[0].trim().slice(0, 12);
    const rest = bracketMatch[2].trim();
    return {
      badge: tag || '任务指令',
      tone: '',
      title: clipSingleLine(rest, 110),
      markdown: rest,
      raw: text,
    };
  }

  const firstLine = clipSingleLine(text.split('\n')[0], 110);
  return {
    badge: '任务输入',
    tone: '',
    title: firstLine,
    markdown: text.length > 110 || text.includes('\n') ? text : '',
    raw: text,
  };
}

function renderFormattedSystemInput(rawText, artifactIndex, timeText, stateKey) {
  const parsed = parseSystemInputMessage(rawText);
  const details = node('details', 'sys-event');
  if (stateKey) {
    details.dataset.sysEventKey = stateKey;
    details.open = Boolean(disclosureState.get(stateKey));
    details.addEventListener('toggle', () => {
      disclosureState.set(stateKey, details.open);
    });
  }

  const sum = node('summary', 'sys-event-sum');
  const caret = node('span', 'sys-event-caret', '▸');
  const badge = node('span', 'sys-event-badge' + (parsed.tone ? ' ' + parsed.tone : ''), parsed.badge);
  const title = node('span', 'sys-event-title', parsed.title);
  title.title = parsed.title;
  sum.append(caret, badge, title);
  if (timeText) sum.append(node('span', 'sys-event-time tnum', timeText));
  details.append(sum);

  const body = node('div', 'sys-event-body');
  if ((parsed.meta && parsed.meta.length) || parsed.url || parsed.jumpActorId) {
    const metaRow = node('div', 'sys-event-meta');
    for (const m of parsed.meta || []) {
      metaRow.append(node('span', 'micro-pill', m));
    }
    const safeUrl = safeHttpUrl(parsed.url);
    if (safeUrl) {
      const link = node('a', 'ext-chip', '查看来源 ↗');
      link.href = safeUrl;
      link.target = '_blank';
      link.rel = 'noreferrer';
      metaRow.append(link);
    }
    if (parsed.jumpActorId) {
      const jump = node('button', 'ext-chip', '打开该 Worker →');
      jump.type = 'button';
      jump.addEventListener('click', () => selectEntity('actor', parsed.jumpActorId));
      metaRow.append(jump);
    }
    body.append(metaRow);
  }

  if (parsed.kv && parsed.kv.length) {
    const dl = node('dl', 'sys-event-kv');
    for (const [k, v] of parsed.kv) {
      dl.append(node('dt', '', k), node('dd', '', v));
    }
    body.append(dl);
  }

  if (parsed.markdown) {
    const md = node('div', 'md-body');
    md.append(renderSafeMarkdown(parsed.markdown, { streaming: false, artifactIndex }));
    body.append(md);
  } else if (!parsed.kv?.length) {
    body.append(node('div', 'log-text', parsed.raw || ''));
  }

  if (parsed.rawPretty) {
    const rawDet = node('details', 'sys-event-raw');
    rawDet.append(node('summary', '', '查看原始 JSON'), node('pre', 'mono', parsed.rawPretty));
    body.append(rawDet);
  }

  details.append(body);
  return details;
}

const STATUS_ROLE_LABELS = new Set(['执行异常中断', '执行异常', '待启动', '等待审批', '权限确认', '等待回答', '待处理请求', '运行等待', '推进中', '等待人工处理']);

function compactTargetLabel(actor, fallback) {
  const roleLabel = String(actor?.display?.roleLabel || '').replace(/\s+/g, ' ').trim();
  if (roleLabel && !STATUS_ROLE_LABELS.has(roleLabel)) {
    return roleLabel.length > 14 ? roleLabel.slice(0, 14) + '…' : roleLabel;
  }
  const refKey = displayRefKey(actor);
  if (refKey) return refKey + ' 执行者';
  const raw = String(displayShortTitle(actor) || fallback || '').replace(/\s+/g, ' ').trim();
  if (!raw) return '执行者';
  return raw.length > 12 ? raw.slice(0, 12) + '…' : raw;
}

function getComposerTargets(target) {
  if (!target) return [];
  if (target.kind === 'actor') {
    const full = target.actor.role === 'coordinator'
      ? (projectName(target.actor.projectId) + ' · 协调者')
      : (displayFullTitle(target.actor) || formatShortId(target.actor.id));
    const label = target.actor.role === 'coordinator'
      ? '项目协调者'
      : compactTargetLabel(target.actor, formatShortId(target.actor.id));
    return [{ id: target.actor.id, label, full, actor: target.actor }];
  }
  const list = [];
  const workers = Array.isArray(target.biz.workers) ? target.biz.workers : [];
  const tasksById = taskMap();
  for (let i = 0; i < workers.length; i++) {
    const rawW = workers[i];
    const w = tasksById.get(rawW.id) || rawW;
    const code = typeof cpWorkerShortCode === 'function' ? cpWorkerShortCode(w, i) : ('W' + (i + 1));
    const base = typeof cpWorkerGoalTitle === 'function' ? cpWorkerGoalTitle(w) : compactTargetLabel(w, 'Worker ' + (i + 1));
    const shortBase = base.length > 16 ? base.slice(0, 16) + '…' : base;
    const full = displayFullTitle(w) || formatShortId(w.id);
    list.push({ id: w.id, label: code + ' · ' + shortBase, full, actor: w });
  }
  const project = projectById(target.biz.projectId);
  if (project?.coordinatorTaskId && !list.some(item => item.id === project.coordinatorTaskId)) {
    const coord = taskMap().get(project.coordinatorTaskId) || null;
    list.push({ id: project.coordinatorTaskId, label: '项目协调者', full: project.name + ' · 项目协调者', actor: coord });
  }
  return list;
}

function formatExecutionIdentity(actor) {
  const exec = actor?.workerExecution?.profile || actor?.execution || null;
  if (!exec) return '';
  return [executionRouteLabel(exec), exec.model, exec.reasoningEffort].filter(Boolean).join(' · ');
}

function renderComposer(target) {
  const box = $('composer-box');
  const roBar = $('composer-readonly-bar');
  const roTrust = $('composer-ro-trust');
  if (!box && !roBar) return;

  if (!isLocalWritable || !target) {
    if (box) box.hidden = true;
    if (roBar) roBar.hidden = !target;
    const effortSlot = $('effort-picker-slot');
    if (effortSlot) { effortSlot.hidden = true; effortSlot.replaceChildren(); }
    if (roTrust && target?.kind === 'business') {
      roTrust.textContent = '信任档位：' + (target.biz.trustLevel || 'supervised');
    } else if (roTrust) {
      roTrust.textContent = '';
    }
    return;
  }

  if (roBar) roBar.hidden = true;
  if (box) box.hidden = false;

  const targets = getComposerTargets(target);
  const scope = currentScopeKey(target);
  if (!targets.some(item => item.id === composerTargetId)) {
    composerTargetId = target.kind === 'business' && target.focusWorker?.id
      ? target.focusWorker.id
      : (targets[0]?.id || '');
  }
  const activeTarget = targets.find(item => item.id === composerTargetId) || targets[0] || null;
  const targetIsRunning = Boolean(activeTarget?.actor && (activeTarget.actor.executionStatus === 'running' || activeTarget.actor.status === 'running'));
  const targetHasBlockingRequest = Boolean(activeTarget?.actor && Array.isArray(activeTarget.actor.requests) && activeTarget.actor.requests.some(r => r && r.isBlocking !== false));
  const nextKey = JSON.stringify([scope, targets.map(t => t.id + ':' + t.label), composerTargetId, formatExecutionIdentity(activeTarget?.actor), composerSending, targetIsRunning, targetHasBlockingRequest]);
  if (nextKey !== composerRenderKey) {
    composerRenderKey = nextKey;
    const sel = $('composer-target');
    if (sel) {
      const frag = document.createDocumentFragment();
      for (const item of targets) {
        const opt = node('option', '', '@ ' + item.label);
        opt.value = item.id;
        if (item.full) opt.title = item.full;
        if (item.id === composerTargetId) opt.selected = true;
        frag.append(opt);
      }
      sel.replaceChildren(frag);
      sel.disabled = targets.length <= 1 || composerSending;
    }
    const idSpan = $('composer-identity');
    if (idSpan) idSpan.textContent = formatExecutionIdentity(activeTarget?.actor);
    renderEffortPicker(activeTarget?.actor || null);
    const input = $('composer-input');
    if (input) {
      input.placeholder = activeTarget
        ? ('给 ' + activeTarget.label + ' 发消息…（运行中自动热插话 · /btw 旁支）')
        : '当前无可发送对象';
      input.disabled = !activeTarget || composerSending;
    }
  }
  const sendBtn = $('composer-send-btn');
  if (sendBtn) sendBtn.disabled = composerSending || !activeTarget || !composerDraft.trim();
  if (typeof cpSyncComposerVisuals === 'function') cpSyncComposerVisuals(target);
}

function buildPrimaryContextSummary(anchorText) {
  const target = resolveDrawerTarget();
  if (!target) return anchorText || '';
  const parts = [];
  if (target.kind === 'business') {
    parts.push('Business task: ' + (displayRefKey(target.biz) || '') + ' ' + displayFullTitle(target.biz));
    const rollup = businessRollup(target.biz);
    parts.push('Status: ' + rollup.status + ' (' + rollup.subLabel + ')');
    if (rollup.note) parts.push('Summary: ' + rollup.note);
  } else {
    parts.push('Actor: ' + (displayRefKey(target.actor) || '') + ' ' + displayFullTitle(target.actor));
  }
  if (anchorText && anchorText.trim()) {
    parts.push('Focused message:\n' + anchorText.trim().slice(0, 6000));
  } else if (entries.length) {
    const recent = entries.slice(-6).map(ev => '[' + (ev.label || ev.type) + '] ' + (ev.text || '').slice(0, 800)).join('\n');
    parts.push('Recent timeline:\n' + recent);
  }
  return parts.join('\n\n').slice(0, 12000);
}

async function updateActorReasoningEffortCommand(actor, nextEffort) {
  if (!isLocalWritable || !actor?.id || !nextEffort) return;
  const key = 'effort:' + actor.id;
  if (inFlightCommands.has(key)) return;
  inFlightCommands.add(key);
  composerRenderKey = null;
  renderComposer(resolveDrawerTarget());
  try {
    const response = await commandFetch('/api/v1/actors/' + encodeURIComponent(actor.id) + '/reasoning-effort', {
      method: 'POST',
      body: JSON.stringify({ reasoningEffort: nextEffort }),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload?.error || ('切换思考强度失败 · HTTP ' + response.status));
    const timing = payload?.appliesOn === 'next_turn' ? '下一回合生效' : '下次交互生效';
    showToast('思考强度已切换为 ' + nextEffort + '（' + timing + '）');
    if (selectedId === actor.id) needsDetail = true;
    await refresh(true);
  } catch (error) {
    showToast(error?.message || String(error));
  } finally {
    inFlightCommands.delete(key);
    composerRenderKey = null;
    renderComposer(resolveDrawerTarget());
  }
}

function renderEffortPicker(actor) {
  const slot = $('effort-picker-slot');
  if (!slot) return;
  const exec = actor?.execution || null;
  const allowed = Array.isArray(exec?.allowedEfforts) ? exec.allowedEfforts : [];
  if (!actor || !exec || allowed.length === 0) {
    slot.hidden = true;
    slot.replaceChildren();
    return;
  }
  const busy = inFlightCommands.has('effort:' + actor.id);
  const sel = node('select', 'effort-select');
  sel.setAttribute('aria-label', '思考强度');
  sel.title = isLocalWritable ? '实时切换思考强度（下回合生效，不重启会话）' : '只读模式不可修改';
  sel.disabled = !isLocalWritable || busy || composerSending;
  for (const eff of allowed) {
    const opt = node('option', '', '强度: ' + eff);
    opt.value = eff;
    if (eff === exec.reasoningEffort) opt.selected = true;
    sel.append(opt);
  }
  sel.addEventListener('change', () => {
    const val = sel.value;
    if (val && val !== exec.reasoningEffort) {
      void updateActorReasoningEffortCommand(actor, val);
    }
  });
  slot.hidden = false;
  slot.replaceChildren(sel);
}

async function recoverActorCommand(actor, clearUncertainThread) {
  if (!isLocalWritable || !actor?.id) return;
  const key = 'rec:' + actor.id;
  if (inFlightCommands.has(key)) return;
  inFlightCommands.add(key);
  drawerGuidanceKey = null;
  renderDrawer();
  try {
    const response = await commandFetch('/api/v1/actors/' + encodeURIComponent(actor.id) + '/recover', {
      method: 'POST',
      body: JSON.stringify({ clearUncertainThread: Boolean(clearUncertainThread) }),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload?.error || ('恢复失败 · HTTP ' + response.status));
    showToast(payload?.clearedOperations > 0 ? '已解除未决锁并恢复执行' : '已触发恢复执行');
    if (selectedId === actor.id) needsDetail = true;
    await refresh(true);
  } catch (error) {
    showToast(error?.message || String(error));
  } finally {
    inFlightCommands.delete(key);
    drawerGuidanceKey = null;
    renderDrawer();
  }
}

async function controlActorCommand(actor, action) {
  if (!isLocalWritable || !actor?.id) return;
  const key = 'ctrl:' + actor.id;
  if (inFlightCommands.has(key)) return;
  inFlightCommands.add(key);
  businessOverviewKey = null;
  drawerHeaderKey = null;
  renderDrawer();
  try {
    const response = await commandFetch('/api/v1/actors/' + encodeURIComponent(actor.id) + '/control', {
      method: 'POST',
      body: JSON.stringify({ action }),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload?.error || ('操作失败 · HTTP ' + response.status));
    showToast(action === 'pause' ? '已中断并暂停该 Worker' : '已恢复该 Worker 执行');
    if (selectedId === actor.id) needsDetail = true;
    await refresh(true);
  } catch (error) {
    showToast(error?.message || String(error));
  } finally {
    inFlightCommands.delete(key);
    businessOverviewKey = null;
    drawerHeaderKey = null;
    renderDrawer();
  }
}

async function sendComposerMessage() {
  if (!isLocalWritable || composerSending) return;
  const input = $('composer-input');
  const raw = String(input ? input.value : composerDraft).trim();
  if (!raw) return;

  if (/^\/btw(?:\s|$)/i.test(raw) || (typeof cpComposerMode === 'string' && cpComposerMode === 'btw')) {
    const question = raw.replace(/^\/btw\s*/i, '').trim();
    composerDraft = '';
    if (input) { input.value = ''; autoResizeTextarea(input, 140); }
    renderComposer(resolveDrawerTarget());
    await openNewSideThread('当前线程快照 · /btw', '', question);
    return;
  }

  const targetId = composerTargetId;
  if (!targetId) {
    showToast('当前没有可接收消息的代理');
    return;
  }
  const targetActor = taskMap().get(targetId) || null;
  const targetWasRunning = Boolean(targetActor && (targetActor.executionStatus === 'running' || targetActor.status === 'running'));
  composerSending = true;
  renderComposer(resolveDrawerTarget());
  try {
    const response = await commandFetch('/api/v1/actors/' + encodeURIComponent(targetId) + '/messages', {
      method: 'POST',
      body: JSON.stringify({
        text: raw,
      }),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload?.error || ('发送失败 · HTTP ' + response.status));
    composerDraft = '';
    composerInterruptCurrentTurn = false;
    if (input) { input.value = ''; autoResizeTextarea(input, 140); }
    if (payload?.deferredByNativeRequest) {
      showToast('⏳ 目标正等待原生审批，新消息已安全排队，审批通过后自动热注入');
    } else if (payload?.queuedBehindRunningTurn) {
      showToast('📥 已入队（当前排队 ' + (payload.pendingQueueCount || 1) + ' 条，将在本轮结束后送达）');
    } else if (targetWasRunning) {
      showToast('⚡ 已实时热注入当前活跃回合（步骤边界动态采纳）');
    } else {
      showToast('已写入持久信箱并唤醒代理');
    }
    if (selectedId === targetId) needsDetail = true;
    scheduleControlRefresh();
  } catch (error) {
    showToast(error?.message || String(error));
  } finally {
    composerSending = false;
    renderComposer(resolveDrawerTarget());
  }
}

function updateSideBadges(target) {
  const scope = currentScopeKey(target);
  const list = scope ? (sideThreadsByScope.get(scope) || []) : [];
  const count = list.length;
  const headBadge = $('side-head-count');
  if (headBadge) {
    headBadge.hidden = count <= 0;
    headBadge.textContent = String(count);
  }
  const tabBadge = $('rinsp-side-count');
  if (tabBadge) {
    tabBadge.hidden = count <= 0;
    tabBadge.textContent = String(count);
  }
}

function sideThreadsFingerprint(list) {
  try {
    return JSON.stringify(list || []);
  } catch {
    return String(Date.now());
  }
}

function sideScopeHasRunning(scopeKey) {
  if (!scopeKey) return false;
  const list = sideThreadsByScope.get(scopeKey) || [];
  return list.some(item => item && item.status === 'running');
}

function findScopeKeyForSideThread(sideThreadId) {
  for (const [scopeKey, list] of sideThreadsByScope.entries()) {
    if (Array.isArray(list) && list.some(item => item && item.id === sideThreadId)) return scopeKey;
  }
  return currentScopeKey();
}

function syncSideThreadPaneForTarget(target) {
  updateSideBadges(target);
  if (!rightInspectorOpen || rightInspectorTab !== 'side') return;
  const scope = currentScopeKey(target);
  if (!scope) {
    if (lastRenderedSideScope !== '') renderSideThreadPane(false);
    return;
  }
  const needsLoad = !sideThreadsLoadedScopes.has(scope);
  if (lastRenderedSideScope !== scope) {
    renderSideThreadPane(true);
  }
  if (needsLoad || sideScopeHasRunning(scope)) {
    void loadSideThreads(scope);
  }
}

function maybePollRunningSideThreads(force) {
  const scope = currentScopeKey();
  if (!scope) return;
  const shouldSync = sideScopeHasRunning(scope) || (force && rightInspectorOpen && rightInspectorTab === 'side');
  if (!shouldSync) return;
  const now = Date.now();
  if (!force && now - lastSidePollAt < 3000) return;
  if (sideLoadingScopes.has(scope)) return;
  lastSidePollAt = now;
  void loadSideThreads(scope);
}

function scheduleSideThreadRefresh(scopeKey) {
  const activeScope = currentScopeKey();
  if (scopeKey && scopeKey !== activeScope) {
    sideThreadsLoadedScopes.delete(scopeKey);
    return;
  }
  if (!activeScope) return;
  sideThreadsLoadedScopes.delete(activeScope);
  if (!rightInspectorOpen && !sideThreadsByScope.has(activeScope)) return;
  if (sideRefreshTimer && typeof window.clearTimeout === 'function') {
    window.clearTimeout(sideRefreshTimer);
  }
  if (typeof window.setTimeout === 'function') {
    sideRefreshTimer = window.setTimeout(() => {
      sideRefreshTimer = null;
      void loadSideThreads(activeScope);
    }, 120);
  } else {
    void loadSideThreads(activeScope);
  }
}

async function loadSideThreads(scopeKey) {
  if (!scopeKey || typeof fetch !== 'function') return;
  const seq = (sideLoadSeqByScope.get(scopeKey) || 0) + 1;
  sideLoadSeqByScope.set(scopeKey, seq);
  sideLoadingScopes.add(scopeKey);
  try {
    const response = await fetch('/api/v1/side-threads?scope=' + encodeURIComponent(scopeKey));
    if (!response.ok) return;
    const payload = await response.json().catch(() => null);
    if (!payload || !Array.isArray(payload.sideThreads)) return;
    if (sideLoadSeqByScope.get(scopeKey) !== seq) return;
    const nextFp = sideThreadsFingerprint(payload.sideThreads);
    const prevFp = sideScopeFingerprint.get(scopeKey);
    const changed = nextFp !== prevFp;
    sideThreadsByScope.set(scopeKey, payload.sideThreads);
    sideScopeFingerprint.set(scopeKey, nextFp);
    sideThreadsLoadedScopes.add(scopeKey);
    lastSidePollAt = Date.now();
    if (currentScopeKey() === scopeKey) {
      updateSideBadges();
      if (rightInspectorOpen && rightInspectorTab === 'side' && (changed || lastRenderedSideScope !== scopeKey)) {
        renderSideThreadPane(changed);
      }
    }
  } catch {}
  finally {
    if (sideLoadSeqByScope.get(scopeKey) === seq) {
      sideLoadingScopes.delete(scopeKey);
    }
  }
}

function openSideFromEntry(label, excerpt) {
  if (!isLocalWritable) {
    showToast('局域网只读模式不支持新建旁支');
    return;
  }
  void openNewSideThread(label || '消息快照', excerpt || '', '');
}

async function openNewSideThread(anchorLabel, anchorExcerpt, initialMessage) {
  if (!isLocalWritable) {
    showToast('局域网只读模式不支持新建旁支');
    return;
  }
  const target = resolveDrawerTarget();
  const scopeKey = currentScopeKey(target);
  if (!scopeKey) return;
  setRightInspector('side', true);
  sideSending = true;
  renderSideThreadPane();
  try {
    const projectId = target.kind === 'business' ? target.biz.projectId : target.actor.projectId;
    const taskId = composerTargetId || (target.kind === 'actor' ? target.actor.id : target.focusWorker?.id);
    const body = {
      scopeKey,
      anchorLabel: anchorLabel || '当前线程快照',
      contextSummary: buildPrimaryContextSummary(anchorExcerpt),
      ...(projectId ? { projectId } : {}),
      ...(taskId ? { taskId } : {}),
      ...(initialMessage ? { initialMessage } : {}),
    };
    const response = await commandFetch('/api/v1/side-threads', {
      method: 'POST',
      body: JSON.stringify(body),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok || !payload.sideThread) {
      throw new Error(payload?.error || ('创建旁支失败 · HTTP ' + response.status));
    }
    const existing = (sideThreadsByScope.get(scopeKey) || []).filter(item => item.id !== payload.sideThread.id);
    existing.push(payload.sideThread);
    sideThreadsByScope.set(scopeKey, existing);
    sideScopeFingerprint.set(scopeKey, sideThreadsFingerprint(existing));
    sideThreadsLoadedScopes.add(scopeKey);
    activeSideThreadByScope.set(scopeKey, payload.sideThread.id);
    updateSideBadges();
    renderSideThreadPane(true);
    if (!initialMessage) {
      const sInput = $('side-input');
      if (sInput && typeof sInput.focus === 'function') sInput.focus();
    }
  } catch (error) {
    showToast(error?.message || String(error));
    sideThreadsLoadedScopes.delete(scopeKey);
    void loadSideThreads(scopeKey);
  } finally {
    sideSending = false;
    renderSideThreadPane(false);
  }
}

async function sendSideMessage(sideThreadId, rawText) {
  if (!isLocalWritable || sideSending) return;
  const text = String(rawText || '').trim();
  if (!text) return;
  const fallbackScopeKey = findScopeKeyForSideThread(sideThreadId);
  sideSending = true;
  renderSideThreadPane(false);
  try {
    const response = await commandFetch('/api/v1/side-threads/' + encodeURIComponent(sideThreadId) + '/messages', {
      method: 'POST',
      body: JSON.stringify({ text }),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok || !payload.sideThread) {
      throw new Error(payload?.error || ('发送失败 · HTTP ' + response.status));
    }
    sideDraftById.set(sideThreadId, '');
    const scopeKey = payload.sideThread.scopeKey;
    const list = (sideThreadsByScope.get(scopeKey) || []).map(item => item.id === sideThreadId ? payload.sideThread : item);
    sideThreadsByScope.set(scopeKey, list);
    sideScopeFingerprint.set(scopeKey, sideThreadsFingerprint(list));
    sideThreadsLoadedScopes.add(scopeKey);
    renderSideThreadPane(true);
  } catch (error) {
    showToast(error?.message || String(error));
    if (fallbackScopeKey) {
      sideThreadsLoadedScopes.delete(fallbackScopeKey);
      void loadSideThreads(fallbackScopeKey);
    }
  } finally {
    sideSending = false;
    renderSideThreadPane(false);
  }
}

async function dropSideThread(sideThreadId) {
  if (!isLocalWritable) return;
  const scopeKey = currentScopeKey();
  try {
    const response = await commandFetch('/api/v1/side-threads/' + encodeURIComponent(sideThreadId), { method: 'DELETE' });
    if (!response.ok && response.status !== 404) {
      const payload = await response.json().catch(() => ({}));
      throw new Error(payload?.error || ('丢弃失败 · HTTP ' + response.status));
    }
    const next = (sideThreadsByScope.get(scopeKey) || []).filter(item => item.id !== sideThreadId);
    sideThreadsByScope.set(scopeKey, next);
    sideScopeFingerprint.set(scopeKey, sideThreadsFingerprint(next));
    activeSideThreadByScope.set(scopeKey, next[next.length - 1]?.id || '');
    sideDraftById.delete(sideThreadId);
    updateSideBadges();
    renderSideThreadPane(false);
    showToast('已丢弃只读旁支会话');
  } catch (error) {
    showToast(error?.message || String(error));
  }
}

function renderSideThreadPane(scrollBottom) {
  const anchorBar = $('side-anchor-bar');
  const msgBox = $('side-messages');
  const compWrap = $('side-composer-wrap');
  if (!anchorBar || !msgBox || !compWrap) return;

  const scopeKey = currentScopeKey();
  lastRenderedSideScope = scopeKey || '';
  const list = scopeKey ? (sideThreadsByScope.get(scopeKey) || []) : [];
  let activeId = activeSideThreadByScope.get(scopeKey) || '';
  if (!list.some(item => item.id === activeId)) {
    activeId = list[list.length - 1]?.id || '';
    activeSideThreadByScope.set(scopeKey, activeId);
  }
  const active = list.find(item => item.id === activeId) || null;

  anchorBar.replaceChildren();
  const actions = node('div', 'side-anchor-actions');
  if (active) {
    const lbl = node('span', 'side-anchor-label', '⑂ ' + active.anchorLabel);
    lbl.title = active.anchorLabel + '（只读隔离 · 不写入主线程）';
    anchorBar.append(lbl);
    if (list.length > 1) {
      const pick = node('select', 'select-compact');
      for (let i = 0; i < list.length; i++) {
        const opt = node('option', '', '旁支 ' + (i + 1));
        opt.value = list[i].id;
        if (list[i].id === active.id) opt.selected = true;
        pick.append(opt);
      }
      pick.addEventListener('change', () => {
        activeSideThreadByScope.set(scopeKey, pick.value);
        renderSideThreadPane(true);
      });
      actions.append(pick);
    }
    if (isLocalWritable) {
      const addBtn = node('button', 'icon-btn', '＋');
      addBtn.type = 'button';
      addBtn.title = '新建只读旁支';
      addBtn.addEventListener('click', () => void openNewSideThread('当前线程快照', '', ''));
      const delBtn = node('button', 'icon-btn', '⌫');
      delBtn.type = 'button';
      delBtn.title = '丢弃当前旁支';
      delBtn.addEventListener('click', () => void dropSideThread(active.id));
      actions.append(addBtn, delBtn);
    }
  } else {
    anchorBar.append(node('span', 'side-anchor-label', '暂无旁支会话'));
    if (isLocalWritable && scopeKey) {
      const addBtn = node('button', 'icon-btn icon-btn-text', '＋ 新建旁支');
      addBtn.type = 'button';
      addBtn.disabled = sideSending;
      addBtn.addEventListener('click', () => void openNewSideThread('当前线程快照', '', ''));
      actions.append(addBtn);
    }
  }
  anchorBar.append(actions);

  msgBox.replaceChildren();
  if (!active) {
    const empty = node('div', 'rinsp-empty', '旁支会话运行在只读隔离的临时线程中：不改文件、不推送飞书、不干扰主 Worker。可点「新建旁支」、悬停代理回复点「从此处开旁支」，或在主输入框输入 /btw 开启。');
    msgBox.append(empty);
  } else if (!active.messages.length && active.status !== 'running') {
    msgBox.append(node('div', 'rinsp-empty', '已载入主线程上下文快照（只读隔离）。直接在下方提问，聊完可丢弃或一键带回主线程。'));
  } else {
    for (const m of active.messages) {
      if (m.role === 'user') {
        msgBox.append(node('div', 'side-msg-user', m.text));
      } else {
        const wrap = node('div', 'side-msg-agent');
        const body = node('div', 'md-body');
        body.append(renderSafeMarkdown(m.text || '', { streaming: Boolean(m.streaming) }));
        wrap.append(body);
        if (isLocalWritable && !m.streaming && m.text) {
          const backBtn = node('button', 'turn-act-btn', '↙ 带回主线程');
          backBtn.type = 'button';
          backBtn.addEventListener('click', () => {
            composerDraft = '参考旁支结论：\n' + m.text + '\n\n请据此继续处理。';
            const cInput = $('composer-input');
            if (cInput) {
              cInput.value = composerDraft;
              autoResizeTextarea(cInput, 140);
              if (typeof cInput.focus === 'function') cInput.focus();
            }
            renderComposer(resolveDrawerTarget());
            showToast('已填入主线程输入框，确认后发送');
          });
          wrap.append(backBtn);
        }
        msgBox.append(wrap);
      }
    }
  }
  if (active && active.status === 'running') {
    const st = node('div', 'side-status-line');
    st.append(node('span', 'dot running pulse'), node('span', '', '旁支正在只读响应…'));
    msgBox.append(st);
  } else if (active && active.status === 'error' && active.error) {
    msgBox.append(node('div', 'side-status-line err', '错误：' + active.error));
  }

  compWrap.replaceChildren();
  if (active) {
    if (!isLocalWritable) {
      compWrap.append(node('div', 'side-ro-hint', '局域网只读模式 · 仅观测'));
    } else {
      const box = node('div', 'side-input-box');
      const ta = node('textarea', 'side-input');
      ta.id = 'side-input';
      ta.rows = 1;
      ta.placeholder = '在旁支中追问（不写入主线程）…';
      ta.value = sideDraftById.get(active.id) || '';
      ta.disabled = sideSending || active.status === 'running';
      const sendBtn = node('button', 'side-send-btn', '↑');
      sendBtn.type = 'button';
      sendBtn.title = '发送';
      sendBtn.disabled = ta.disabled || !ta.value.trim();
      ta.addEventListener('input', () => {
        sideDraftById.set(active.id, ta.value);
        sendBtn.disabled = ta.disabled || !ta.value.trim();
        autoResizeTextarea(ta, 100);
      });
      ta.addEventListener('keydown', e => {
        if (e.key === 'Enter' && !e.shiftKey) {
          if (typeof e.preventDefault === 'function') e.preventDefault();
          void sendSideMessage(active.id, ta.value);
        }
      });
      sendBtn.addEventListener('click', () => void sendSideMessage(active.id, ta.value));
      box.append(ta, sendBtn);
      compWrap.append(box);
    }
  }

  if (scrollBottom && typeof msgBox.scrollHeight === 'number') {
    msgBox.scrollTop = msgBox.scrollHeight;
  }
}

function autoResizeTextarea(el, maxPx) {
  if (!el || !el.style) return;
  el.style.height = 'auto';
  if (typeof el.scrollHeight === 'number') {
    el.style.height = Math.min(el.scrollHeight, maxPx) + 'px';
  }
}

function openFirstCoordinator() {
  const projects = snapshot?.projects || [];
  const chosen = projects.find(p => !projectFilter || p.id === projectFilter) || projects[0];
  if (!chosen?.coordinatorTaskId) {
    showToast('当前没有可用的项目协调者');
    return;
  }
  if (viewMode !== 'panorama') setViewMode('panorama');
  selectEntity('actor', chosen.coordinatorTaskId);
  if (isLocalWritable) {
    const input = $('composer-input');
    if (input && typeof input.focus === 'function') input.focus();
  }
}

function openCommandPalette() {
  const backdrop = $('cmd-palette-backdrop');
  const input = $('cmd-palette-input');
  if (!backdrop || !input) return;
  cmdPaletteOpen = true;
  backdrop.hidden = false;
  input.value = '';
  renderCommandPalette('');
  if (typeof input.focus === 'function') input.focus();
}

function closeCommandPalette() {
  const backdrop = $('cmd-palette-backdrop');
  cmdPaletteOpen = false;
  if (backdrop) backdrop.hidden = true;
}

function renderCommandPalette(query) {
  const listEl = $('cmd-palette-list');
  if (!listEl) return;
  const q = String(query || '').trim().toLowerCase();
  const items = [
    { title: '与项目协调者对话', hint: '协调者', run: () => openFirstCoordinator() },
    { title: '切换到 · 专注连批收件箱', hint: '视图', run: () => setViewMode('focus') },
    { title: '切换到 · 全景态势', hint: '视图', run: () => setViewMode('panorama') },
    { title: '切换外观主题（跟随 / 暗夜 / 浅雾）', hint: '主题', run: () => cycleTheme() },
  ];
  if (snapshot?.intakeRulesConfigured) {
    items.push({ title: '打开 · 自定义自动接单规则', hint: '配置', run: () => openIntakeModal('intake') });
    items.push({ title: '打开 · 验收与 PR 交付策略', hint: '策略', run: () => openIntakeModal('delivery') });
  }
  if (snapshot?.remoteNodesConfigured) {
    items.push({ title: '打开 · 远端节点与局域网 IP / 技能同步', hint: '网络', run: () => openIntakeModal('nodes') });
  }
  if (snapshot?.bugToAutotestConfigured && typeof btaOpenModal === 'function') {
    items.push({ title: '打开 · 已修复缺陷转自动化用例（轨道 D）', hint: '转用例', run: () => btaOpenModal() });
  }
  for (const biz of businessTasksList()) {
    const ref = displayRefKey(biz);
    const title = (ref ? ref + ' ' : '') + displayShortTitle(biz);
    const rollup = businessRollup(biz);
    items.push({
      title,
      hint: rollup.subLabel || OP_STATUS[rollup.status].shortLabel,
      run: () => {
        if (viewMode !== 'panorama') setViewMode('panorama');
        selectEntity('business', biz.id);
      },
    });
  }
  const filtered = items.filter(it => !q || it.title.toLowerCase().includes(q) || it.hint.toLowerCase().includes(q));
  const frag = document.createDocumentFragment();
  if (!filtered.length) {
    frag.append(node('div', 'empty-box', '未找到匹配的任务或命令'));
  } else {
    for (const it of filtered.slice(0, 24)) {
      const btn = node('button', 'cmd-row');
      btn.type = 'button';
      btn.append(node('span', 'cmd-row-title', it.title), node('span', 'cmd-row-hint', it.hint));
      btn.addEventListener('click', () => {
        closeCommandPalette();
        it.run();
      });
      frag.append(btn);
    }
  }
  listEl.replaceChildren(frag);
}

function bindWorkspaceV3() {
  initTheme();
  loadSplitPrefs();
  lastNarrowRail = isNarrowRailViewport();
  bindSplitSash($('rail-sash'), 'rail');
  bindSplitSash($('right-inspector-sash'), 'right');
  $('theme-toggle-btn')?.addEventListener('click', cycleTheme);

  const toggleRail = () => {
    const state = deriveWorkbenchState();
    if (state.workspaceMode === 'focus_zero') {
      railUserOpen = true;
      setViewMode('panorama');
      showToast('当前待拍板队列已清零，已为您展开全景态势');
      return;
    }
    if (state.workspaceMode === 'focus_queue') {
      if (state.narrowFocusQueue) {
        railUserOpen = !(railUserOpen === true);
        reconcileWorkbenchShell();
      } else {
        setFocusQueueOpen(!focusQueueUserOpen);
      }
      return;
    }
    const currentOpen = railUserOpen === null ? !isNarrowRailViewport() : railUserOpen;
    railUserOpen = !currentOpen;
    reconcileWorkbenchShell();
  };
  $('rail-toggle-btn')?.addEventListener('click', toggleRail);
  $('drawer-debug-toggle-btn')?.addEventListener('click', () => {
    debugPanelOpen = !debugPanelOpen;
    renderDebugPanel(resolveDrawerTarget());
  });
  $('new-coord-task-btn')?.addEventListener('click', openFirstCoordinator);
  $('empty-open-coord')?.addEventListener('click', openFirstCoordinator);
  $('empty-open-cmd')?.addEventListener('click', openCommandPalette);
  $('cmd-palette-trigger')?.addEventListener('click', openCommandPalette);

  $('side-toggle-btn')?.addEventListener('click', () => {
    if (rightInspectorOpen && rightInspectorTab === 'side') setRightInspector('side', false);
    else setRightInspector('side', true);
  });
  $('right-insp-toggle-btn')?.addEventListener('click', () => {
    if (rightInspectorOpen && rightInspectorTab !== 'side') setRightInspector(rightInspectorTab, false);
    else setRightInspector(rightInspectorTab === 'side' ? 'file' : rightInspectorTab, true);
  });
  $('rinsp-close-btn')?.addEventListener('click', () => setRightInspector(rightInspectorTab, false));
  $('rinsp-tab-file')?.addEventListener('click', () => setRightInspector('file', true));
  $('rinsp-tab-side')?.addEventListener('click', () => setRightInspector('side', true));
  $('rinsp-tab-info')?.addEventListener('click', () => setRightInspector('info', true));

  $('shell-scrim')?.addEventListener('click', () => {
    if (isNarrowRailViewport()) railUserOpen = false;
    if (isNarrowRightViewport()) rightInspectorOpen = false;
    syncWorkspacePanes();
  });

  const cInput = $('composer-input');
  if (cInput) {
    cInput.addEventListener('input', () => {
      composerDraft = cInput.value || '';
      autoResizeTextarea(cInput, 140);
      const sendBtn = $('composer-send-btn');
      if (sendBtn) sendBtn.disabled = composerSending || !composerDraft.trim();
    });
    cInput.addEventListener('keydown', event => {
      if (event.key === 'Enter' && !event.shiftKey) {
        if (typeof event.preventDefault === 'function') event.preventDefault();
        void sendComposerMessage();
      }
    });
  }
  $('composer-send-btn')?.addEventListener('click', () => void sendComposerMessage());
  $('composer-target')?.addEventListener('change', event => {
    composerTargetId = event?.target?.value || '';
    composerRenderKey = null;
    renderComposer(resolveDrawerTarget());
  });

  $('cmd-palette-input')?.addEventListener('input', event => renderCommandPalette(event?.target?.value || ''));
  $('cmd-palette-backdrop')?.addEventListener('click', event => {
    if (event?.target === $('cmd-palette-backdrop')) closeCommandPalette();
  });

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('resize', () => {
      const nowNarrowRail = isNarrowRailViewport();
      if (nowNarrowRail !== lastNarrowRail) {
        railUserOpen = null;
        lastNarrowRail = nowNarrowRail;
      }
      syncWorkspacePanes();
    });
  }
  syncWorkspacePanes();
}

renderAccessBadge();
renderViewModeControls();
bindEvents();
bindWorkspaceV3();
startControlStream();
refresh();
if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      renderRuntime();
      void refresh();
      if (typeof maybePollRunningSideThreads === 'function') maybePollRunningSideThreads(true);
    }
  });
}
window.setInterval(() => {
  if (typeof document !== 'undefined' && document.hidden) return;
  renderRuntime();
  refresh();
  if (typeof maybePollRunningSideThreads === 'function') maybePollRunningSideThreads(false);
}, 1000);
`;

export const dashboardScript = baseDashboardScript + '\n' + dashboardControlPlaneScript + '\n' + dashboardBugToAutotestScript;
