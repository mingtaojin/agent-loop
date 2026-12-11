export const dashboardScript = String.raw`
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

let snapshot = null;
let snapshotStale = false;
let snapshotReceivedAt = 0;
let polling = false;

let statusFilter = 'all';
let projectFilter = '';
let searchQuery = '';
let includeArchived = false;
let archiveDisclosureOpen = null;

let selectedEntity = null;
let drawerTab = 'live';
let streamFilter = 'all';
let drawerWidth = 580;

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

let followingBottom = true;
let unreadLiveCount = 0;
let programmaticScroll = false;
const DETAIL_UNRENDERED = {};
let entriesRevision = 0;
let primaryRenderKey = null;
let timelineRenderKey = null;
let drawerHeaderKey = null;
let drawerGuidanceKey = null;
let drawerMemberKey = null;
let drawerTabsKey = null;
let streamFilterKey = null;
let businessOverviewKey = null;
let metaViewKey = null;
let detailRenderRef = DETAIL_UNRENDERED;
let toastTimer = null;

function resetDrawerRenderKeys() {
  drawerHeaderKey = null;
  drawerGuidanceKey = null;
  drawerMemberKey = null;
  drawerTabsKey = null;
  streamFilterKey = null;
  businessOverviewKey = null;
  metaViewKey = null;
  timelineRenderKey = null;
  detailRenderRef = DETAIL_UNRENDERED;
}

const disclosureState = new Map();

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
  return typeof url === 'string' && /^https?:\/\//.test(url) ? url : null;
}

function showToast(message) {
  const el = $('toast');
  if (!el) return;
  el.textContent = message;
  setClass(el, 'show', true);
  if (toastTimer && typeof window.clearTimeout === 'function') window.clearTimeout(toastTimer);
  if (typeof window.setTimeout === 'function') {
    toastTimer = window.setTimeout(() => setClass(el, 'show', false), 2000);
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
  if (source.kind === 'manual') return '原始请求 · ' + source.messageId;
  if (source.kind === 'received-goal') return '协作目标 · ' + source.inputId;
  return '协调者目标 · ' + source.key + ' v' + source.version;
}

function businessSourceText(source) {
  if (!source) return '';
  if (source.kind === 'issue') return source.title;
  return source.text || '';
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
  if (!top) return { status: 'idle', subLabel: '待派发', rank: 2, counts, note: '尚未委派 Worker' };
  if (top.status === 'completed') return { status: 'idle', subLabel: '待验收归档', rank: 2, counts, note: '子 Worker 已完工，待协调者确认归档' };
  return { status: top.status, subLabel: top.subLabel, rank: top.rank, counts, note: '' };
}

function executionRouteLabel(execution) {
  return execution.node && execution.node !== 'local' ? execution.backend + '@' + execution.node : execution.backend;
}

function executionIdentityText(execution) {
  return executionRouteLabel(execution) + ' · ' + execution.model + ' (' + execution.reasoningEffort + ')';
}

function conciseActorSummary(actor) {
  if (!actor) return '无可用记录';
  const op = fallbackActorOperational(actor);
  if (op.guidance && op.guidance.prompt) return op.guidance.prompt;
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

function createStatusBadge(status, subLabel, compact) {
  const meta = OP_STATUS[status] || OP_STATUS.idle;
  const badge = node('span', 'status-badge ' + meta.key);
  if (meta.key === 'completed') {
    badge.append(node('span', 'status-icon', subLabel === '已终止' ? '—' : '✓'));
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
      node('span', 'coord-note', conciseActorSummary(coord)),
      node('span', 'coord-inspect-hint', '↗'),
    );
    pill.addEventListener('click', () => selectEntity('actor', project.coordinatorTaskId));
    frag.append(pill);
  }
  container.replaceChildren(frag);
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
    const btn = node('button', 'kpi-pill' + (def.cls ? ' ' + def.cls : '') + (active ? ' active' : ''));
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
  const runningItems = [];
  const idleItems = [];
  const archivedItems = [];

  for (const biz of business) {
    if (!projOk(biz.projectId)) continue;
    const rollup = businessRollup(biz);
    const projName = biz.project?.name || projectName(biz.projectId);
    const repo = biz.source?.kind === 'issue' ? biz.source.repository : null;
    const bizTextHit = matchesSearch([biz.id, biz.title, projName, businessSourceLabel(biz.source), repo, biz.owner?.taskId, biz.owner?.title, rollup.subLabel]);
    const workers = (biz.workers || []).map(row => tasksById.get(row.id) || row);

    const matchedWorkers = workers.filter(worker => {
      const op = fallbackActorOperational(worker);
      const statusHit = statusFilter === 'all' || op.status === statusFilter;
      const textHit = bizTextHit || matchesSearch([
        worker.id,
        worker.title,
        projName,
        worker.sourceLabel,
        worker.repository,
        worker.execution?.backend,
        worker.execution?.node,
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
      if (!flagged.length && !runningSiblings.length) {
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
    const textHit = matchesSearch([worker.id, worker.title, projName, worker.sourceLabel, worker.repository, worker.execution?.backend, worker.execution?.node, worker.execution ? executionRouteLabel(worker.execution) : null, worker.execution?.model, op.subLabel]);
    if (!statusHit || !textHit) continue;

    const entry = { kind: 'actor', actor: worker, biz: null, projectName: projName, operational: op };
    if (op.status === 'attention' || op.status === 'failed') urgentItems.push(entry);
    else if (op.status === 'running') runningItems.push(entry);
    else if (op.status === 'completed') archivedItems.push(entry);
    else idleItems.push(entry);
  }

  urgentItems.sort((a, b) => b.operational.rank - a.operational.rank || (b.actor.updatedAt || 0) - (a.actor.updatedAt || 0));
  const itemTime = item => item.kind === 'business' ? (item.biz.updatedAt || 0) : (item.actor.updatedAt || 0);
  runningItems.sort((a, b) => itemTime(b) - itemTime(a));
  idleItems.sort((a, b) => itemTime(b) - itemTime(a));
  archivedItems.sort((a, b) => itemTime(b) - itemTime(a));

  return { urgentItems, runningItems, idleItems, archivedItems };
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
  const timeEl = node('span', 'time-cell tnum', relativeTime(actor.updatedAt));
  timeEl.title = formatExactTime(actor.updatedAt);
  top.append(topLeft, timeEl);

  const titleEl = node('div', 'urgent-title', actor.title);
  titleEl.title = actor.title;

  const parentEl = node('div', 'urgent-parent', biz ? ('所属任务：' + businessSourceLabel(biz.source) + ' · ' + biz.title) : ('未关联业务任务的旧记录 · ' + (actor.sourceLabel || '派单')));
  if (biz) parentEl.title = biz.title;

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
    const titleEl = node('span', 'compact-row-title', actor.title);
    titleEl.title = actor.title;
    const subPrefix = biz ? ('[' + biz.title + '] ') : '';
    const subText = subPrefix + conciseActorSummary(actor);
    const subEl = node('span', 'compact-row-sub', subText);
    subEl.title = subText;
    main.append(titleEl, subEl);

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
  const titleEl = node('span', 'compact-row-title', biz.title);
  titleEl.title = biz.title;
  const summary = conciseBusinessSummary(biz, rollup, workers);
  const subEl = node('span', 'compact-row-sub', summary);
  subEl.title = summary;
  main.append(titleEl, subEl);

  const projWrap = node('div', 'compact-row-proj');
  projWrap.append(node('span', 'project-chip', projName));

  const timeEl = node('div', 'time-cell tnum', relativeTime(biz.updatedAt));
  timeEl.title = formatExactTime(biz.updatedAt);

  btn.append(badgeWrap, main, projWrap, timeEl);
  btn.addEventListener('click', () => selectEntity('business', biz.id));
  return btn;
}

function buildLaneCard(options) {
  const section = node('section', 'lane-card' + (options.urgent ? ' lane-urgent' : ''));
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
  const { urgentItems, runningItems, idleItems, archivedItems } = computeFilteredProjection();

  const grid = node('div', 'scheme-b-grid');
  const leftCol = node('div', 'triage-col');
  leftCol.append(buildLaneCard({
    id: 'lane-urgent',
    urgent: true,
    dot: 'attention',
    pulse: false,
    title: '立即关注 · 人工介入 & 执行失败',
    count: urgentItems.length,
    subtitle: '按严重度置顶',
    rows: urgentItems.map(buildUrgentItemRow),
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
    subtitle: '点击右侧原地看实时日志流',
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
    summary.append(left, node('span', 'sec-note', '低饱和归档'));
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
  const key = JSON.stringify([
    snapshot?.projects,
    snapshot?.businessTasks,
    snapshot?.tasks,
    snapshot?.unassociatedWorkers,
    selectedEntity,
    statusFilter,
    projectFilter,
    searchQuery,
    includeArchived,
    snapshotStale,
  ]);
  if (!force && key === primaryRenderKey) return;
  primaryRenderKey = key;
  renderCoordinatorStrip();
  renderKpiFilters();
  renderPrimaryPane();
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
  const showHistoryUnavailable = Boolean(selectedId && detail?.history?.kind === 'unavailable');
  const nextKey = JSON.stringify([
    target.kind,
    target.kind === 'actor' ? target.actor.id : target.biz.id,
    guidance,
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
      box.append(node('p', 'guidance-body', guidance.prompt));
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

    box.append(node('div', 'readonly-note', '🔒 只读边界：观测台不提供直接批准、驳回、派单或重试按钮，请前往上述外部去向完成处置。'));
    frag.append(box);
  }

  if (selectedId && detail?.history?.kind === 'unavailable') {
    const hist = node('div', 'guidance-banner stale-history');
    const head = node('div', 'guidance-head');
    head.append(node('span', '', 'ⓘ 执行历史局部降级'), node('span', 'guidance-meta', 'history: unavailable'));
    hist.append(head, node('p', 'guidance-body guidance-body-compact', (detail.history.reason || '执行历史暂不可用') + '；业务消息与诊断仍可查阅。'));
    frag.append(hist);
  }

  slot.replaceChildren(frag);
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
      workers.map(worker => [worker.id, fallbackActorOperational(worker).status, worker.title]),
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
      chip.append(
        node('span', 'dot ' + op.status + (op.status === 'running' ? ' pulse' : '')),
        node('span', '', worker.title.length > 16 ? worker.title.slice(0, 16) + '…' : worker.title),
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
        activeBiz.map(biz => [biz.id, businessRollup(biz).status, biz.title]),
      ]);
      if (nextKey === drawerMemberKey) return;
      drawerMemberKey = nextKey;

      const bar = node('div', 'member-switcher');
      bar.append(node('span', 'member-switcher-label', '负责活跃任务 (' + activeBiz.length + '):'));
      for (const biz of activeBiz) {
        const rollup = businessRollup(biz);
        const chip = node('button', 'member-chip');
        chip.type = 'button';
        chip.append(
          node('span', 'dot ' + rollup.status),
          node('span', '', biz.title.length > 18 ? biz.title.slice(0, 18) + '…' : biz.title),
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

function renderBusinessOverview(target) {
  const container = $('business-overview');
  if (!container) return;
  const { biz, rollup } = target;
  const workers = biz.workers || [];
  const tasksById = taskMap();
  const sorted = workers.map(row => tasksById.get(row.id) || row)
    .sort((a, b) => fallbackActorOperational(b).rank - fallbackActorOperational(a).rank || (b.updatedAt || 0) - (a.updatedAt || 0));
  const projectLabel = (biz.project?.name || projectName(biz.projectId)) + (biz.project?.directory ? ' · ' + biz.project.directory : '');
  const nextKey = JSON.stringify([
    biz.id,
    biz.version,
    biz.source,
    biz.lifecycle,
    biz.owner,
    projectLabel,
    rollup,
    sorted.map(worker => {
      const op = fallbackActorOperational(worker);
      return [worker.id, worker.title, op.status, op.subLabel, conciseActorSummary(worker), worker.execution];
    }),
    snapshotStale,
  ]);
  if (nextKey === businessOverviewKey) return;
  businessOverviewKey = nextKey;

  const frag = document.createDocumentFragment();

  const sourceCard = node('div', 'kv-card');
  const sourceTitle = node('div', 'kv-card-title');
  sourceTitle.append(node('span', '', '原始任务来源（完整保留）'), node('span', 'source-chip', businessSourceLabel(biz.source)));
  sourceCard.append(sourceTitle);
  const rawText = businessSourceText(biz.source);
  if (rawText) sourceCard.append(node('div', 'kv-source-body', rawText));

  if (biz.source?.kind === 'manual' && biz.source.attachments?.length) {
    const attachWrap = node('div', 'attachment-list');
    for (const att of biz.source.attachments) {
      attachWrap.append(node('span', 'ref-pill', (att.kind === 'image' ? '图片' : '文件') + ' · ' + (att.name || att.key)));
    }
    sourceCard.append(attachWrap);
  }
  const sourceUrl = biz.source?.kind === 'issue' ? safeHttpUrl(biz.source.url) : null;
  if (sourceUrl) {
    const linkWrap = node('div', 'kv-note');
    const link = node('a', 'source-ext-link', '查看原始外部链接 ↗');
    link.href = sourceUrl;
    link.target = '_blank';
    link.rel = 'noreferrer';
    linkWrap.append(link);
    sourceCard.append(linkWrap);
  }
  frag.append(sourceCard);

  const lifecycleCard = node('div', 'kv-card');
  const lcTitle = node('div', 'kv-card-title');
  lcTitle.append(node('span', '', '业务生命周期与聚合态势'), node('span', 'meta-code', 'version v' + biz.version));
  lifecycleCard.append(lcTitle);

  const dl = node('dl', 'meta-dl');
  const rollupDd = node('dd', '');
  rollupDd.append(createStatusBadge(rollup.status, rollup.subLabel, false));
  const ownerDd = node('dd', '');
  const ownerBtn = node('button', 'crumb-link', (biz.owner?.title || biz.owner?.taskId || '项目协调者') + ' ↗');
  ownerBtn.type = 'button';
  if (biz.owner?.taskId) ownerBtn.addEventListener('click', () => selectEntity('actor', biz.owner.taskId));
  ownerDd.append(ownerBtn);

  dl.append(
    node('dt', '', '当前聚合态'), rollupDd,
    node('dt', '', '业务周期'), node('dd', '', biz.lifecycle.kind === 'historical' ? ('historical (' + biz.lifecycle.outcome + ')') : 'active (活动业务任务)'),
    node('dt', '', '阶段结论'), node('dd', 'prose-dd', biz.lifecycle.summary || '—'),
    node('dt', '', '负责协调者'), ownerDd,
    node('dt', '', '所属项目'), node('dd', '', projectLabel),
  );
  if (rollup.note && rollup.note !== biz.lifecycle.summary) {
    dl.append(node('dt', '', '聚合提示'), node('dd', 'prose-dd', rollup.note));
  }
  lifecycleCard.append(dl);
  frag.append(lifecycleCard);

  const head = node('div', 'biz-section-head');
  head.append(
    node('span', '', '关联 Worker（' + workers.length + '）'),
    node('span', 'biz-section-hint', '点击任意 Worker 立即进入实时日志流'),
  );
  frag.append(head);

  if (!workers.length) {
    frag.append(node('div', 'empty-box empty-box-dashed', '该业务任务尚未委派 Worker，等待项目协调者决策或人工授权。'));
  } else {
    for (const worker of sorted) {
      const op = fallbackActorOperational(worker);
      const card = node('button', 'biz-worker-card');
      card.type = 'button';
      card.dataset.selectActor = worker.id;
      const top = node('div', 'biz-worker-head');
      top.append(createStatusBadge(op.status, op.subLabel, false));
      if (worker.execution) {
        top.append(node('span', 'identity-chip', executionIdentityText(worker.execution)));
      }
      card.append(
        top,
        node('div', 'biz-worker-title', worker.title),
        node('div', 'biz-worker-sub', conciseActorSummary(worker)),
      );
      card.addEventListener('click', () => selectEntity('actor', worker.id));
      frag.append(card);
    }
  }

  container.replaceChildren(frag);
}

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

  const rawCard = node('div', 'kv-card');
  const rawTitle = node('div', 'kv-card-title');
  rawTitle.append(node('span', '', '底层原始运行态（渐进式披露）'), createStatusBadge(op.status, op.subLabel, false));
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

  const execText = actor.execution
    ? executionIdentityText(actor.execution)
    : (actor.threadBackend ? actor.threadBackend + (actor.threadNode && actor.threadNode !== 'local' ? '@' + actor.threadNode : '') : '尚未关联');
  const completionHistoryText = (actor.completionHistory || []).length
    ? actor.completionHistory.map(item => formatExactTime(item.at) + ' · [' + item.outcome + '] ' + item.summary).join('\n')
    : '尚无正式结束记录';

  addRow('角色', actor.role === 'coordinator' ? '项目协调者 (coordinator)' : actor.role === 'worker' ? '执行者 (worker)' : '未关联角色');
  addRow('执行身份', execText);
  addRow('Actor ID', actor.id, true);
  addRow('所属项目', actor.projectId ? projectName(actor.projectId) : '未关联项目');
  addRow('归属业务任务', biz ? (biz.id + ' · v' + biz.version) : (actor.role === 'coordinator' ? '统筹项目全部业务任务' : '未关联业务任务'));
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

  if (actor.lifecycle?.kind === 'completed' && actor.lifecycle.deliveryReferences?.length) {
    const refCard = node('div', 'kv-card');
    refCard.append(node('div', 'kv-card-title', '交付引用记录'));
    const wrap = node('div', 'attachment-list');
    for (const ref of actor.lifecycle.deliveryReferences) {
      wrap.append(node('span', 'ref-pill', ref));
    }
    refCard.append(wrap);
    frag.append(refCard);
  }

  container.replaceChildren(frag);
}

function renderHistory() {
  const target = $('history');
  if (!target) return;
  if (!detail) {
    target.replaceChildren(node('div', 'empty-box', '正在读取消息记录…'));
    return;
  }
  const frag = document.createDocumentFragment();
  for (const input of detail.inputs || []) {
    const item = node('article', 'msg-item');
    const head = node('div', 'msg-head');
    head.append(
      node('strong', '', '输入 · ' + (input.origin || 'user') + (input.status ? ' (' + input.status + ')' : '')),
      node('time', 'mono tnum', formatExactTime(input.createdAt)),
    );
    item.append(head, node('div', 'msg-body', input.text || ''));
    if (input.attachments?.length) {
      const attWrap = node('div', 'attachment-list');
      for (const att of input.attachments) attWrap.append(node('span', 'ref-pill', att.kind + ' · ' + att.name));
      item.append(attWrap);
    }
    frag.append(item);
  }
  for (const output of detail.outputs || []) {
    const item = node('article', 'msg-item out');
    const head = node('div', 'msg-head');
    head.append(node('strong', '', '输出' + (output.status ? ' (' + output.status + ')' : '')));
    item.append(head, node('div', 'msg-body', output.text || ''));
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

function updateJumpLatestButton() {
  const btn = $('jump-latest-btn');
  const countEl = $('jump-latest-count');
  const pill = $('follow-pill');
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
    target.replaceChildren(node('div', 'empty-box', entries.length ? '当前过滤条件下没有匹配的事件' : '尚无可见执行事件，等待底层代理输出…'));
    updateJumpLatestButton();
    return;
  }

  const prevScrollTop = target.scrollTop || 0;

  const turns = [];
  for (const entry of visible) {
    const key = entry.phase || (entry.turnId ? 'TURN ' + entry.turnId.slice(0, 8) : '执行记录');
    let group = turns[turns.length - 1];
    if (!group || group.key !== key) {
      group = { key, startedAt: entry.createdAt, blocks: [] };
      turns.push(group);
    }
    if (entry.type === 'TOOL_CALL') {
      const lastBlock = group.blocks[group.blocks.length - 1];
      if (lastBlock && lastBlock.kind === 'tool_group') {
        lastBlock.items.push(entry);
      } else {
        group.blocks.push({ kind: 'tool_group', groupKey: key + '::tools::' + entry.id, items: [entry] });
      }
    } else {
      group.blocks.push({ kind: 'entry', entry });
    }
  }

  const activeGroupKeys = new Set();
  const frag = document.createDocumentFragment();

  for (const turn of turns) {
    const section = node('section', 'turn-block');
    const head = node('div', 'turn-header');
    head.append(
      node('span', 'turn-pill', turn.key),
      node('span', 'turn-line'),
      node('span', 'turn-time tnum', formatClock(turn.startedAt)),
    );
    section.append(head);

    for (const block of turn.blocks) {
      if (block.kind === 'tool_group') {
        activeGroupKeys.add(block.groupKey);
        const details = node('details', 'tool-group');
        details.dataset.groupKey = block.groupKey;
        const defaultOpen = streamFilter === 'tools';
        details.open = disclosureState.has(block.groupKey) ? disclosureState.get(block.groupKey) : defaultOpen;
        details.addEventListener('toggle', () => {
          disclosureState.set(block.groupKey, details.open);
        });

        const labelCounts = new Map();
        for (const item of block.items) {
          const toolLabel = item.label || '工具调用';
          labelCounts.set(toolLabel, (labelCounts.get(toolLabel) || 0) + 1);
        }
        const summaryNames = [...labelCounts.entries()].map(([name, count]) => count > 1 ? name + ' ×' + count : name).join(', ');

        const sum = node('summary', '');
        const left = node('span', 'tool-sum-left');
        left.append(
          node('span', 'tool-caret', '▸'),
          node('span', 'tool-sum-label', '已折叠 ' + block.items.length + ' 次工具调用'),
          node('span', 'tool-sum-names', '· ' + summaryNames),
        );
        sum.append(left, node('span', 'tool-meta-tag', '仅元数据'));
        details.append(sum);

        const list = node('div', 'tool-list');
        for (const item of block.items) {
          const row = node('div', 'tool-row');
          row.append(
            node('span', 'tool-badge', item.label || 'TOOL'),
            node('span', 'tool-desc', item.text || ''),
            node('span', 'tool-time tnum', formatClock(item.createdAt)),
          );
          list.append(row);
        }
        details.append(list);
        section.append(details);
        continue;
      }

      const ev = block.entry;
      if (ev.type === 'INPUT') {
        const card = node('article', 'log-input');
        card.dataset.type = ev.type;
        const meta = node('div', 'log-meta-head');
        meta.append(node('span', 'log-kind-tag', '↳ ' + (ev.label || '任务输入')), node('time', 'mono tnum', formatClock(ev.createdAt)));
        card.append(meta, node('div', 'log-text', ev.text || ''));
        section.append(card);
      } else if (ev.type === 'NARRATIVE') {
        const card = node('article', 'log-narrative');
        card.dataset.type = ev.type;
        const meta = node('div', 'log-meta-head');
        meta.append(node('span', 'log-kind-tag', '✦ ' + (ev.label || 'AI 可见叙述')), node('time', 'mono tnum', formatClock(ev.createdAt)));
        card.append(meta, node('div', 'narrative-body', ev.text || ''));
        section.append(card);
      } else if (ev.type === 'OUTPUT' || ev.type === 'EVIDENCE') {
        const card = node('article', 'log-output');
        card.dataset.type = ev.type;
        const meta = node('div', 'log-meta-head');
        meta.append(node('span', 'log-kind-tag', '✓ ' + (ev.label || (ev.type === 'EVIDENCE' ? '验证证据' : '最终产出'))), node('time', 'mono tnum', formatClock(ev.createdAt)));
        card.append(meta, node('div', 'narrative-body', ev.text || ''));
        section.append(card);
      } else if (ev.type === 'WAITING' || ev.type === 'BLOCKER' || ev.type === 'RETRY') {
        const isWaiting = ev.type === 'WAITING';
        const card = node('article', 'log-alert ' + (isWaiting ? 'waiting' : 'blocker'));
        card.dataset.type = ev.type;
        const meta = node('div', 'log-meta-head');
        meta.append(node('span', 'log-kind-tag', (isWaiting ? '⏳ ' : '⚠ ') + (ev.label || ev.type)), node('time', 'mono tnum', formatClock(ev.createdAt)));
        card.append(meta, node('div', 'log-text', ev.text || ''));
        section.append(card);
      } else {
        const card = node('article', 'log-phase');
        card.dataset.type = ev.type;
        const meta = node('div', 'log-meta-head');
        meta.append(node('span', 'log-kind-tag', ev.label || ev.type), node('time', 'mono tnum', formatClock(ev.createdAt)));
        card.append(meta);
        if (ev.text) card.append(node('div', 'log-text', ev.text));
        section.append(card);
      }
    }
    frag.append(section);
  }

  for (const existingKey of [...disclosureState.keys()]) {
    if (!activeGroupKeys.has(existingKey)) disclosureState.delete(existingKey);
  }

  target.replaceChildren(frag);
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

function renderDrawerTabs(target) {
  const container = $('drawer-tabs');
  if (!container) return;

  let msgCount = 0;
  let diagCount = 0;
  let nextKey;
  if (target.kind === 'business') {
    drawerTab = drawerTab === 'live' && target.focusWorker ? 'live' : 'overview';
    const focusOp = target.focusWorker ? fallbackActorOperational(target.focusWorker) : null;
    nextKey = JSON.stringify([
      'business',
      target.biz.id,
      drawerTab,
      (target.biz.workers || []).length,
      target.focusWorker?.id || '',
      focusOp?.status || '',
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
    const overviewTab = node('button', 'd-tab' + (valid === 'overview' ? ' active' : ''));
    overviewTab.type = 'button';
    overviewTab.dataset.drawerTab = 'overview';
    overviewTab.append(node('span', '', '任务概览与成员'), node('span', 'tab-badge tnum', (target.biz.workers || []).length));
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
  const showOverview = target.kind === 'business' && drawerTab === 'overview';
  const showHistory = target.kind === 'actor' && drawerTab === 'history';
  const showDiag = target.kind === 'actor' && drawerTab === 'diagnostics';
  const showMeta = target.kind === 'actor' && drawerTab === 'meta';

  if ($('drawer-stream-toolbar')) $('drawer-stream-toolbar').hidden = !showLive;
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
  if (current.kind === 'business') {
    if (nextTab === 'live' && current.focusWorker) {
      if (selectedId !== current.focusWorker.id) {
        void connectActor(current.focusWorker.id, false);
        return;
      }
    } else if (nextTab === 'overview' && selectedId) {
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

function renderDrawer() {
  const workspace = $('workspace');
  const drawer = $('inspector-drawer');
  const backdrop = $('drawer-backdrop');
  const target = resolveDrawerTarget();

  if (!target) {
    resetDrawerRenderKeys();
    setClass(workspace, 'drawer-open', false);
    if (drawer) {
      drawer.hidden = true;
      setClass(drawer, 'closed', true);
    }
    setClass(backdrop, 'open', false);
    if ($('jump-latest-btn')) $('jump-latest-btn').hidden = true;
    return;
  }

  setClass(workspace, 'drawer-open', true);
  if (drawer) {
    if (drawer.hidden) drawer.hidden = false;
    setClass(drawer, 'closed', false);
    const widthPx = drawerWidth + 'px';
    if (drawer.style && drawer.style.width !== widthPx) drawer.style.width = widthPx;
  }
  setClass(backdrop, 'open', true);

  const crumbs = $('drawer-crumbs');
  const titleEl = $('task-title');
  const badgeEl = $('task-badge');
  const idEl = $('task-id');
  const identityEl = $('task-identity');
  const updatedEl = $('updated-at');
  const sourceLink = $('source-link');

  if (target.kind === 'actor') {
    const { actor, biz, operational: op } = target;
    const projLabel = projectName(actor.projectId);
    const url = safeHttpUrl(actor.sourceUrl || (biz?.source?.kind === 'issue' ? biz.source.url : null));
    const nextHeaderKey = JSON.stringify([
      'actor',
      actor.id,
      actor.title || actor.id,
      actor.role || '',
      projLabel,
      biz?.id || '',
      biz?.title || '',
      op.status,
      op.subLabel,
      actor.execution,
      url || '',
      snapshotStale,
    ]);
    if (nextHeaderKey !== drawerHeaderKey) {
      drawerHeaderKey = nextHeaderKey;
      if (crumbs) {
        const frag = document.createDocumentFragment();
        frag.append(node('span', 'project-chip', projLabel));
        frag.append(node('span', '', '/'));
        if (biz) {
          const backBtn = node('button', 'crumb-link', biz.title);
          backBtn.type = 'button';
          backBtn.title = biz.title;
          backBtn.addEventListener('click', () => selectEntity('business', biz.id));
          frag.append(backBtn, node('span', '', '/'));
        }
        frag.append(node('span', '', actor.role === 'coordinator' ? '项目协调者' : biz ? 'Worker' : '未关联旧记录'));
        crumbs.replaceChildren(frag);
      }
      if (titleEl) titleEl.textContent = actor.title || actor.id;
      if (badgeEl) {
        badgeEl.className = 'status-badge ' + op.status;
        const freshBadge = createStatusBadge(op.status, op.subLabel, false);
        badgeEl.replaceChildren(...Array.from(freshBadge.childNodes));
      }
      if (idEl) { idEl.hidden = false; idEl.textContent = actor.id; }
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
        if (url) sourceLink.href = url;
        else if (typeof sourceLink.removeAttribute === 'function') sourceLink.removeAttribute('href');
      }
    }
    const nextUpdated = '更新于 ' + relativeTime(actor.updatedAt);
    if (updatedEl && updatedEl.textContent !== nextUpdated) updatedEl.textContent = nextUpdated;
  } else {
    const { biz, rollup } = target;
    const projLabel = biz.project?.name || projectName(biz.projectId);
    const url = biz.source?.kind === 'issue' ? safeHttpUrl(biz.source.url) : null;
    const nextHeaderKey = JSON.stringify([
      'business',
      biz.id,
      biz.title,
      biz.version,
      projLabel,
      rollup.status,
      rollup.subLabel,
      url || '',
      snapshotStale,
    ]);
    if (nextHeaderKey !== drawerHeaderKey) {
      drawerHeaderKey = nextHeaderKey;
      if (crumbs) {
        const frag = document.createDocumentFragment();
        frag.append(
          node('span', 'project-chip', projLabel),
          node('span', '', '/'),
          node('span', '', '业务任务'),
          node('span', 'meta-code', 'v' + biz.version),
        );
        crumbs.replaceChildren(frag);
      }
      if (titleEl) titleEl.textContent = biz.title;
      if (badgeEl) {
        badgeEl.className = 'status-badge ' + rollup.status;
        const freshBadge = createStatusBadge(rollup.status, rollup.subLabel, false);
        badgeEl.replaceChildren(...Array.from(freshBadge.childNodes));
      }
      if (idEl) { idEl.hidden = false; idEl.textContent = biz.id; }
      if (identityEl) { identityEl.hidden = true; }
      if (sourceLink) {
        sourceLink.hidden = !url;
        if (url) sourceLink.href = url;
        else if (typeof sourceLink.removeAttribute === 'function') sourceLink.removeAttribute('href');
      }
    }
    const nextUpdated = '更新于 ' + relativeTime(biz.updatedAt);
    if (updatedEl && updatedEl.textContent !== nextUpdated) updatedEl.textContent = nextUpdated;
  }

  renderGuidanceSlot(target);
  renderMemberSlot(target);
  renderDrawerTabs(target);
  renderStreamFilterBar();

  if (target.kind === 'business') {
    if (drawerTab === 'overview') renderBusinessOverview(target);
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
  disclosureState.clear();
  if ($('stream-status')) $('stream-status').textContent = '只读态势检视';
  if (!snapshotStale) showError('');
  renderConnection();
}

function closeDrawer() {
  disconnectActor();
  selectedEntity = null;
  renderOverview(true);
  renderDrawer();
}

function selectEntity(kind, id) {
  if (kind === 'actor') {
    void selectTask(id, false);
    return;
  }
  const changed = !selectedEntity || selectedEntity.kind !== 'business' || selectedEntity.id !== id;
  disconnectActor();
  selectedEntity = { kind: 'business', id };
  if (changed) {
    drawerTab = 'overview';
    streamFilter = 'all';
    followingBottom = true;
    unreadLiveCount = 0;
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
  const response = await fetch('/api/tasks/' + encodeURIComponent(id));
  if (generation !== selectionGeneration || selectedId !== id) return false;
  if (response.status === 404) {
    closeDrawer();
    return false;
  }
  if (!response.ok) throw new Error('读取 Worker 详情失败');
  const nextDetail = await response.json();
  if (generation !== selectionGeneration || selectedId !== id) return false;
  if (detail?.threadId !== nextDetail.threadId) entries = [];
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
  } else {
    needsDetail = false;
    detailRetryDelay = 1000;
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
    disclosureState.clear();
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
    disclosureState.clear();
    if ($('stream-status')) $('stream-status').textContent = 'RECONNECTING · 重新读取执行记录';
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
    if ($('stream-status')) $('stream-status').textContent = 'LIVE · 接收执行事件';
  };
  nextStream.onerror = () => {
    if (generation !== selectionGeneration || selectedId !== id || stream !== nextStream) return;
    renderConnection();
    if ($('stream-status')) $('stream-status').textContent = 'RECONNECTING · 自动续接';
  };
  nextStream.addEventListener('reset', () => {
    if (generation !== selectionGeneration || selectedId !== id || stream !== nextStream) return;
    ++selectionGeneration;
    nextStream.close();
    stream = null;
    detail = {
      ...detail,
      history: { kind: 'unavailable', reason: '执行记录已重置，正在重新读取执行历史' },
      timeline: [],
      events: [],
    };
    entries = [];
    ++entriesRevision;
    unreadLiveCount = 0;
    timelineRenderKey = null;
    disclosureState.clear();
    renderDrawer();
    renderConnection();
    if ($('stream-status')) $('stream-status').textContent = 'RECONNECTING · 重新读取执行记录';
    showError(detail.history.reason + '；业务记录仍可查看');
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
  const changed = !selectedEntity || selectedEntity.kind !== 'actor' || selectedEntity.id !== id;
  selectedEntity = { kind: 'actor', id };
  if (changed && !recovering) {
    drawerTab = 'live';
    streamFilter = 'all';
  }
  await connectActor(id, recovering);
}

async function refresh() {
  if (polling) return;
  polling = true;
  try {
    const response = await fetch('/api/snapshot');
    if (!response.ok) throw new Error('读取看板失败 · HTTP ' + response.status);
    snapshot = await response.json();
    snapshotStale = false;
    snapshotReceivedAt = Date.now();
    showError(detail?.history?.kind === 'unavailable' ? (detail.history.reason || '执行历史暂不可用') + '；业务记录仍可查看' : '');
    renderRuntime();
    renderOverview();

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
    snapshotStale = true;
    renderConnection();
    showError(error.message + (snapshot ? '；以下显示最后已知状态' : '；尚无可用记录'));
    renderRuntime();
    renderOverview();
    if (selectedEntity) renderDrawer();
  } finally {
    polling = false;
  }
}

function bindEvents() {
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

  const runtimeChip = $('runtime-chip');
  const runtimePopover = $('runtime-popover');
  if (runtimeChip && runtimePopover) {
    runtimeChip.addEventListener('click', event => {
      if (event && typeof event.stopPropagation === 'function') event.stopPropagation();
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

  const copyBtn = $('copy');
  if (copyBtn) {
    copyBtn.addEventListener('click', () => {
      const target = drawerTab === 'history' ? $('history')
        : drawerTab === 'diagnostics' ? $('diagnostics')
        : drawerTab === 'meta' ? $('meta-view')
        : drawerTab === 'overview' ? $('business-overview')
        : $('output');
      const text = target ? (target.innerText || target.textContent || '') : '';
      copyText(text, '已复制当前可见记录');
    });
  }

  const outputEl = $('output');
  if (outputEl) {
    outputEl.addEventListener('scroll', () => {
      if (programmaticScroll || drawerTab !== 'live') return;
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

  const resizer = $('drawer-resizer');
  if (resizer) {
    resizer.addEventListener('mousedown', event => {
      if (event && typeof event.preventDefault === 'function') event.preventDefault();
      setClass(resizer, 'dragging', true);
      const onMove = moveEvent => {
        const vw = typeof window.innerWidth === 'number' ? window.innerWidth : 1440;
        const next = Math.min(Math.max(400, vw - moveEvent.clientX), Math.min(860, Math.floor(vw * 0.78)));
        drawerWidth = Math.round(next);
        const drawer = $('inspector-drawer');
        if (drawer && drawer.style) drawer.style.width = drawerWidth + 'px';
      };
      const onUp = () => {
        setClass(resizer, 'dragging', false);
        if (typeof window.removeEventListener === 'function') {
          window.removeEventListener('mousemove', onMove);
          window.removeEventListener('mouseup', onUp);
        }
      };
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    });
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
      if (event.key === 'Escape') {
        if (runtimePopover && !runtimePopover.hidden) {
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

  window.addEventListener('beforeunload', () => { if (stream) stream.close(); });
}

bindEvents();
refresh();
window.setInterval(() => {
  renderRuntime();
  refresh();
}, 1000);
`;
