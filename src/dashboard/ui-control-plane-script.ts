export const dashboardControlPlaneScript = String.raw`
/* ==================== Control Plane v4: Observability, Trace Waterfall, Direct Manipulation & Multi-Dim Stats ==================== */

let cpDensityMode = 'focus';
let cpCriticalPathOnly = false;
let cpHistoryExpanded = false;
let cpSelectedWorkerId = '';
let cpSelectedStepIndex = -1;
let cpBrushedWorkerId = '';
let cpMasterPlanOpen = false;
let cpRowMenuWorkerId = '';
let cpStatsOpen = false;
let cpStatsRange = '7d';
let cpStatsTab = 'overview';
let cpReassignOpen = false;
let cpReassignWorkerId = '';
let cpReassignSelectedNode = '';
let cpReassignCarryHandoff = true;
let cpReassignNote = '';
let cpReassignBusy = false;
let cpIntakeAdvOpen = false;
let cpComposerMode = 'steer';
let cpLiveTickHandle = null;

const cpStartupSnapshotOpen = new Map();
const cpGithubAssigneesCache = new Map();
const cpDecisionCustomDrafts = new Map();

function cpNowMs() {
  return Date.now();
}

function cpSafeRect(el) {
  if (el && typeof el.getBoundingClientRect === 'function') {
    return el.getBoundingClientRect();
  }
  return { left: 120, top: 120, right: 200, bottom: 150, width: 80, height: 30 };
}

function cpSafeFocus(el) {
  if (el && typeof el.focus === 'function') el.focus();
}

function cpFormatDurationShort(ms) {
  const sec = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) return h + 'h ' + String(m).padStart(2, '0') + 'm';
  if (m > 0) return String(m).padStart(2, '0') + 'm ' + String(s).padStart(2, '0') + 's';
  return s + 's';
}

function cpFormatClockOffset(ms) {
  const sec = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
}

function cpWorkerShortCode(worker, fallbackIndex) {
  if (!worker) return 'W1';
  if (worker.role === 'coordinator') return 'COORD';
  if (worker.shortCode && typeof worker.shortCode === 'string') return worker.shortCode;
  const full = taskMap().get(worker.id);
  if (full?.shortCode) return full.shortCode;
  return 'W' + ((Number(fallbackIndex) || 0) + 1);
}

function cpBadgeColorClass(code) {
  if (!code || code === 'COORD' || code === 'TASK') return 'cp-w-coord';
  const m = /^W(\d+)$/i.exec(String(code).trim());
  if (!m) return 'cp-w-c0';
  const idx = (Math.max(1, parseInt(m[1], 10)) - 1) % 8;
  return 'cp-w-c' + idx;
}

function cpBuildWorkerBadge(code, small) {
  const cls = 'cp-w-badge mono ' + cpBadgeColorClass(code) + (small ? ' cp-w-sm' : '');
  return node('span', cls, code || 'W1');
}

function cpBuildReadOnlyTag(worker) {
  if (!worker || worker.accessMode !== 'read-only') return null;
  const el = node('span', 'cp-ro-tag', '只读');
  el.title = '只读沙箱权限：仅可检索与汇报，不可改写代码';
  return el;
}

const CP_DYNAMIC_STATUS_NOISE = new Set([
  '执行推进中',
  '推进中',
  '执行中',
  '运行中',
  '等待中',
  '等待启动',
  '执行代理',
  'Worker',
]);

function cpWorkerGoalTitle(worker) {
  if (!worker) return '未命名轨道';
  const briefGoal = String(worker.dispatchContext?.brief?.goal || '').replace(/\s+/g, ' ').trim();
  if (briefGoal && !CP_DYNAMIC_STATUS_NOISE.has(briefGoal)) {
    return briefGoal.length > 46 ? briefGoal.slice(0, 46) + '…' : briefGoal;
  }
  const candidates = [
    worker.display?.shortTitle,
    worker.title,
    worker.display?.roleLabel,
  ];
  for (const raw of candidates) {
    const clean = String(raw || '').replace(/\s+/g, ' ').trim();
    if (clean && !CP_DYNAMIC_STATUS_NOISE.has(clean)) {
      return clean.length > 46 ? clean.slice(0, 46) + '…' : clean;
    }
  }
  return '执行委派目标 · ' + formatShortId(worker.id || '');
}

function cpResolveWorkerMode(worker) {
  const steps = Array.isArray(worker?.currentPlan?.steps) ? worker.currentPlan.steps : [];
  if (steps.length > 0) return 'plan';
  const tools = Array.isArray(worker?.toolSpans) ? worker.toolSpans : [];
  if (tools.length > 0) return 'tools';
  return 'turn_only';
}

function cpClassifyWorkerState(worker) {
  const op = fallbackActorOperational(worker);
  const comp = worker?.lifecycle?.kind === 'completed' ? worker.lifecycle.outcome : (worker?.formalCompletion || 'open');
  const reassignedTo = worker?.reassignedToShortCode || '';
  const stall = op?.stall || null;
  const planStalled = Boolean(worker?.currentPlan?.stalled);
  const silentMs = Number(stall?.idleMs || 0) > 0
    ? Number(stall.idleMs)
    : (planStalled && worker?.updatedAt ? Math.max(0, cpNowMs() - Number(worker.updatedAt)) : 0);

  if (reassignedTo) {
    return {
      key: 'reassigned',
      label: '改派 ' + reassignedTo,
      pillClass: 'is-reassigned',
      isHistorical: true,
      isActive: false,
      isStalled: false,
      silentMs: 0,
      isCritical: false,
    };
  }
  if (comp === 'delivered' || comp === 'completed' || op.status === 'completed') {
    return {
      key: 'delivered',
      label: '已交付',
      pillClass: 'is-delivered',
      isHistorical: true,
      isActive: false,
      isStalled: false,
      silentMs: 0,
      isCritical: false,
    };
  }
  if (comp === 'failed' || comp === 'cancelled' || op.status === 'failed') {
    return {
      key: 'failed',
      label: '失败终止',
      pillClass: 'is-failed',
      isHistorical: true,
      isActive: false,
      isStalled: false,
      silentMs: 0,
      isCritical: false,
    };
  }
  if (worker?.status === 'paused') {
    return {
      key: 'paused',
      label: '已暂停',
      pillClass: 'is-paused',
      isHistorical: false,
      isActive: true,
      isStalled: false,
      silentMs: 0,
      isCritical: true,
    };
  }
  const isStalled = Boolean(stall || planStalled);
  if (isStalled) {
    return {
      key: 'stalled',
      label: stall?.level === 'hard_warn' ? '静默卡顿' : '静默超时',
      pillClass: 'is-stalled',
      isHistorical: false,
      isActive: true,
      isStalled: true,
      silentMs: Math.max(silentMs, 1000),
      isCritical: true,
    };
  }
  if (op.status === 'running' || worker?.executionStatus === 'running') {
    return {
      key: 'running',
      label: '执行中',
      pillClass: 'is-running',
      isHistorical: false,
      isActive: true,
      isStalled: false,
      silentMs: 0,
      isCritical: true,
    };
  }
  return {
    key: 'waiting',
    label: op.status === 'attention' ? '待人工确认' : '等待汇合',
    pillClass: 'is-waiting',
    isHistorical: false,
    isActive: true,
    isStalled: false,
    silentMs: 0,
    isCritical: op.status === 'attention',
  };
}

function cpBuildStatusPill(state) {
  const pill = node('span', 'cp-status-pill ' + state.pillClass);
  pill.append(node('span', 'cp-status-dot'), node('span', '', state.label));
  return pill;
}

function cpWorkerNodeLabel(worker) {
  const info = resolveWorkerNodeInfo(worker);
  if (info?.node) return info.node;
  if (worker?.threadNode && worker.threadNode !== 'local') return worker.threadNode;
  return '本机';
}

function cpOrderedBizWorkers(biz) {
  if (!biz || !Array.isArray(biz.workers)) return [];
  const tasksById = taskMap();
  const list = biz.workers.map((row, idx) => {
    const full = tasksById.get(row.id);
    const merged = full ? { ...row, ...full, shortCode: full.shortCode || row.shortCode } : row;
    return { worker: merged, idx };
  });
  list.sort((a, b) => {
    const ca = Number(a.worker.createdAt || a.worker.updatedAt || 0);
    const cb = Number(b.worker.createdAt || b.worker.updatedAt || 0);
    if (ca !== cb) return ca - cb;
    return String(a.worker.id || '').localeCompare(String(b.worker.id || ''));
  });
  return list.map((item, idx) => ({
    ...item.worker,
    shortCode: cpWorkerShortCode(item.worker, idx),
  }));
}

function cpComputeBusinessProgress(biz, workers) {
  const list = Array.isArray(workers) ? workers : cpOrderedBizWorkers(biz);
  const total = list.length;
  let done = 0;
  let running = 0;
  let stalled = 0;
  let waiting = 0;
  let bottleneck = null;
  for (const w of list) {
    const st = cpClassifyWorkerState(w);
    if (st.key === 'delivered') done += 1;
    else if (st.key === 'stalled') {
      stalled += 1;
      if (!bottleneck || st.silentMs > bottleneck.state.silentMs) {
        bottleneck = { worker: w, state: st };
      }
    } else if (st.key === 'running' || st.key === 'paused') running += 1;
    else if (!st.isHistorical) waiting += 1;
  }
  const effectiveTotal = Math.max(total, 1);
  const pct = total > 0 ? Math.round((done / effectiveTotal) * 100) : (biz?.lifecycle?.kind === 'historical' ? 100 : 0);
  return { total, done, running, stalled, waiting, pct, bottleneck, workers: list };
}

function cpApplyBrushing(workerId) {
  cpBrushedWorkerId = workerId || '';
  if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return;
  const wfRows = document.querySelectorAll('.cp-wf-row[data-cp-worker-id]');
  for (const row of wfRows) {
    setClass(row, 'is-brushed', Boolean(cpBrushedWorkerId && row.dataset.cpWorkerId === cpBrushedWorkerId));
  }
  const cards = document.querySelectorAll('.biz-worker-card[data-worker-card]');
  for (const card of cards) {
    setClass(card, 'is-brushed', Boolean(cpBrushedWorkerId && card.dataset.workerCard === cpBrushedWorkerId));
  }
}

function cpSelectWaterfallWorker(workerId, options) {
  cpSelectedWorkerId = workerId || '';
  if (typeof options?.stepIndex === 'number') {
    cpSelectedStepIndex = options.stepIndex;
  } else {
    cpSelectedStepIndex = -1;
  }

  if (workerId && workerId !== '__root__') {
    composerTargetId = workerId;
    composerRenderKey = null;
    if (typeof renderComposer === 'function') renderComposer(resolveDrawerTarget());
  }

  if (options?.openInspector) {
    setRightInspector(options.tab || 'steps', true);
  } else if (rightInspectorOpen) {
    const target = resolveDrawerTarget();
    cpRenderRightStepsPanel(target);
    cpRenderStartupSnapshot(target);
  }

  if (options?.focusInput && isLocalWritable) {
    if (options.mode) cpSetComposerMode(options.mode);
    const input = $('composer-input');
    cpSafeFocus(input);
  }

  businessOverviewKey = null;
  const target = resolveDrawerTarget();
  if (target?.kind === 'business' && drawerTab === 'overview') {
    renderBusinessOverview(target);
  }
}

/* ==================== Waterfall Rendering (Strict 3-Column Grid + 3-Tier No-Plan Degradation) ==================== */

function cpRenderBusinessWaterfall(target, mountParent) {
  if (!target || target.kind !== 'business' || !mountParent) return;
  const { biz } = target;
  const workers = cpOrderedBizWorkers(biz);
  if (!workers.length) return;

  const prog = cpComputeBusinessProgress(biz, workers);
  const now = cpNowMs();
  let minStart = Number(biz.createdAt || now);
  for (const w of workers) {
    const t = Number(w.createdAt || w.updatedAt || now);
    if (t > 0 && t < minStart) minStart = t;
  }
  const spanMs = Math.max(60 * 1000, now - minStart);
  const axisMaxPct = 86;
  const toPct = ts => {
    const clamped = Math.max(minStart, Math.min(now, Number(ts) || now));
    return ((clamped - minStart) / spanMs) * axisMaxPct;
  };

  const effectiveSelectedId = cpSelectedWorkerId
    || prog.bottleneck?.worker?.id
    || workers.find(w => cpClassifyWorkerState(w).isActive)?.id
    || workers[workers.length - 1]?.id
    || '__root__';

  const shell = node('section', 'cp-waterfall-shell');
  shell.id = 'cp-trace-waterfall';
  shell.setAttribute('aria-label', '多代理执行时间线瀑布图');

  // 1. Header Row (3 columns)
  const head = node('div', 'cp-wf-grid cp-wf-head');

  const headLeft = node('div', 'cp-wf-head-left');
  const densitySeg = node('div', 'cp-seg-control');
  const focusBtn = node('button', 'cp-seg-btn' + (cpDensityMode === 'focus' ? ' active' : ''), '智能聚焦');
  focusBtn.type = 'button';
  focusBtn.dataset.cpDensity = 'focus';
  focusBtn.addEventListener('click', () => {
    cpDensityMode = 'focus';
    businessOverviewKey = null;
    renderBusinessOverview(resolveDrawerTarget());
  });
  const allBtn = node('button', 'cp-seg-btn' + (cpDensityMode === 'all' ? ' active' : ''), '展开全步骤');
  allBtn.type = 'button';
  allBtn.dataset.cpDensity = 'all';
  allBtn.addEventListener('click', () => {
    cpDensityMode = 'all';
    businessOverviewKey = null;
    renderBusinessOverview(resolveDrawerTarget());
  });
  densitySeg.append(focusBtn, allBtn);

  const critBtn = node('button', 'cp-crit-btn' + (cpCriticalPathOnly ? ' active' : ''), '⚡ 关键路径');
  critBtn.type = 'button';
  critBtn.id = 'cp-crit-toggle-btn';
  critBtn.addEventListener('click', () => {
    cpCriticalPathOnly = !cpCriticalPathOnly;
    businessOverviewKey = null;
    renderBusinessOverview(resolveDrawerTarget());
  });
  headLeft.append(densitySeg, critBtn);

  const headAxis = node('div', 'cp-wf-head-axis');
  const axisInner = node('div', 'cp-wf-axis-inner');
  const tickFractions = [0, 0.25, 0.5, 0.75];
  for (const frac of tickFractions) {
    const tick = node('span', 'cp-wf-tick mono tnum' + (frac === 0 ? ' is-zero' : ''), cpFormatClockOffset(spanMs * frac));
    tick.style.left = (frac * axisMaxPct).toFixed(1) + '%';
    axisInner.append(tick);
  }
  const nowBadge = node('span', 'cp-wf-now-badge mono', 'NOW');
  nowBadge.style.left = axisMaxPct + '%';
  axisInner.append(nowBadge);
  headAxis.append(axisInner);

  const headAct = node('div', 'cp-wf-head-act', '就地操作');
  head.append(headLeft, headAxis, headAct);
  shell.append(head);

  const body = node('div', 'cp-wf-body');

  // 2. Root TASK Progress Row
  const rootRow = node('div', 'cp-wf-grid cp-wf-row' + (effectiveSelectedId === '__root__' ? ' is-selected' : ''));
  rootRow.dataset.cpWorkerId = '__root__';
  rootRow.addEventListener('click', () => cpSelectWaterfallWorker('__root__', { openInspector: true, tab: 'steps' }));

  const rootLabel = node('div', 'cp-wf-cell-label');
  const rootTop = node('div', 'cp-wf-title-line');
  rootTop.append(
    cpBuildWorkerBadge('TASK', false),
    node('span', 'cp-wf-title', '整体计划与总进度'),
    node('span', 'mono tnum', prog.done + '/' + prog.total + ' (' + prog.pct + '%)'),
  );
  const summaryParts = ['已完成 ' + prog.done];
  if (prog.running > 0) summaryParts.push('推进中 ' + prog.running);
  if (prog.stalled > 0) summaryParts.push('阻塞 ' + prog.stalled);
  if (prog.waiting > 0) summaryParts.push('待汇合 ' + prog.waiting);
  const rootSub = node('div', 'cp-wf-sub-line');
  rootSub.append(node('span', 'cp-wf-sub-text', summaryParts.join(' · ')));
  rootLabel.append(rootTop, rootSub);

  const rootTrackCell = node('div', 'cp-wf-cell-track');
  const rootTrackInner = node('div', 'cp-wf-track-inner');
  const rootBar = node('div', 'cp-wf-bar is-root');
  rootBar.style.left = '0%';
  rootBar.style.width = axisMaxPct + '%';
  const denom = Math.max(prog.total, 1);
  if (prog.done > 0) {
    const seg = node('span', 'cp-progress-seg is-ok');
    seg.style.width = ((prog.done / denom) * 100).toFixed(1) + '%';
    rootBar.append(seg);
  }
  if (prog.running > 0) {
    const seg = node('span', 'cp-progress-seg is-info');
    seg.style.width = ((prog.running / denom) * 100).toFixed(1) + '%';
    rootBar.append(seg);
  }
  if (prog.stalled > 0) {
    const seg = node('span', 'cp-progress-seg is-err');
    seg.style.width = ((prog.stalled / denom) * 100).toFixed(1) + '%';
    rootBar.append(seg);
  }
  const rootDur = node('span', 'cp-bar-dur mono tnum', cpFormatDurationShort(spanMs));
  rootDur.dataset.cpLiveSince = String(minStart);
  rootDur.style.left = (axisMaxPct + 2) + '%';
  rootTrackInner.append(rootBar, rootDur);
  rootTrackCell.append(rootTrackInner);

  const rootActCell = node('div', 'cp-wf-cell-act');
  const planBtn = node('button', 'cp-act-btn always-visible', '总计划');
  planBtn.type = 'button';
  planBtn.addEventListener('click', event => {
    stopProp(event);
    cpSelectWaterfallWorker('__root__', { openInspector: true, tab: 'steps' });
  });
  rootActCell.append(planBtn);
  rootRow.append(rootLabel, rootTrackCell, rootActCell);
  body.append(rootRow);

  // 3. Separate Historical vs Active Workers
  const historicalWorkers = [];
  const activeWorkers = [];
  for (const w of workers) {
    const st = cpClassifyWorkerState(w);
    if (st.isHistorical) historicalWorkers.push({ worker: w, state: st });
    else activeWorkers.push({ worker: w, state: st });
  }

  // 3a. Collapsible Historical Summary Row
  if (historicalWorkers.length > 0) {
    const histRow = node('div', 'cp-wf-grid cp-wf-row' + (cpCriticalPathOnly ? ' is-crit-dim' : ''));
    histRow.addEventListener('click', () => {
      cpHistoryExpanded = !cpHistoryExpanded;
      businessOverviewKey = null;
      renderBusinessOverview(resolveDrawerTarget());
    });

    const histLabel = node('div', 'cp-wf-cell-label');
    const histLine = node('div', 'cp-wf-title-line');
    histLine.append(node('span', 'cp-wf-sub-text', (cpHistoryExpanded ? '▾ ' : '▸ ') + '已归档前置'));
    for (const item of historicalWorkers.slice(0, 6)) {
      const mark = item.state.key === 'delivered' ? '✓ ' : '✕ ';
      histLine.append(cpBuildWorkerBadge(mark + item.worker.shortCode, true));
    }
    if (historicalWorkers.length > 6) {
      histLine.append(node('span', 'cp-wf-sub-text mono', '+' + (historicalWorkers.length - 6)));
    }
    histLabel.append(histLine);

    const histTrack = node('div', 'cp-wf-cell-track');
    const histInner = node('div', 'cp-wf-track-inner');
    const histFirstStart = Math.min(...historicalWorkers.map(it => Number(it.worker.createdAt || minStart)));
    const histLastEnd = Math.max(...historicalWorkers.map(it => Number(it.worker.updatedAt || histFirstStart + 15000)));
    const hLeft = toPct(histFirstStart);
    const hWidth = Math.max(8, toPct(histLastEnd) - hLeft);
    const hBar = node('div', 'cp-wf-bar is-compact is-delivered');
    hBar.style.left = hLeft.toFixed(1) + '%';
    hBar.style.width = Math.min(axisMaxPct - hLeft, hWidth).toFixed(1) + '%';
    const hDur = node('span', 'cp-bar-dur mono tnum', cpFormatDurationShort(Math.max(1000, histLastEnd - histFirstStart)));
    hDur.style.left = Math.min(axisMaxPct + 2, hLeft + hWidth + 2).toFixed(1) + '%';
    histInner.append(hBar, hDur);
    histTrack.append(histInner);

    const histAct = node('div', 'cp-wf-cell-act');
    const toggleBtn = node('button', 'cp-act-btn always-visible', cpHistoryExpanded ? '收起' : '展开');
    toggleBtn.type = 'button';
    toggleBtn.addEventListener('click', event => {
      stopProp(event);
      cpHistoryExpanded = !cpHistoryExpanded;
      businessOverviewKey = null;
      renderBusinessOverview(resolveDrawerTarget());
    });
    histAct.append(toggleBtn);
    histRow.append(histLabel, histTrack, histAct);
    body.append(histRow);

    if (cpHistoryExpanded) {
      for (const item of historicalWorkers) {
        cpAppendWorkerTrackRows(body, item.worker, item.state, { minStart, now, spanMs, axisMaxPct, toPct, effectiveSelectedId });
      }
    }
  }

  // 3b. Active Worker Tracks
  for (const item of activeWorkers) {
    cpAppendWorkerTrackRows(body, item.worker, item.state, { minStart, now, spanMs, axisMaxPct, toPct, effectiveSelectedId });
  }

  shell.append(body);
  mountParent.append(shell);
}

function cpAppendWorkerTrackRows(body, worker, state, scale) {
  const mode = cpResolveWorkerMode(worker);
  const steps = Array.isArray(worker.currentPlan?.steps) ? worker.currentPlan.steps : [];
  const tools = Array.isArray(worker.toolSpans) ? worker.toolSpans : [];
  const isSelected = (scale.effectiveSelectedId || cpSelectedWorkerId) === worker.id;
  const dimByCrit = cpCriticalPathOnly && !state.isCritical;

  const wStart = Number(worker.createdAt || scale.minStart);
  const wEnd = state.isActive ? scale.now : Number(worker.updatedAt || (wStart + 20000));
  const wDurMs = Math.max(1000, wEnd - wStart);
  const leftPct = scale.toPct(wStart);
  const rightPct = state.isActive ? scale.axisMaxPct : Math.max(leftPct + 5, scale.toPct(wEnd));
  const widthPct = Math.max(8, Math.min(scale.axisMaxPct - leftPct, rightPct - leftPct));

  const row = node(
    'div',
    'cp-wf-grid cp-wf-row'
      + (isSelected ? ' is-selected' : '')
      + (dimByCrit ? ' is-crit-dim' : ''),
  );
  row.dataset.cpWorkerId = worker.id;
  row.dataset.cpWorkerMode = mode;
  row.addEventListener('mouseenter', () => cpApplyBrushing(worker.id));
  row.addEventListener('mouseleave', () => cpApplyBrushing(''));
  row.addEventListener('click', () => cpSelectWaterfallWorker(worker.id, { openInspector: false }));

  // Column 1: Label + Unified Badge + Status Pill + Subline
  const labelCell = node('div', 'cp-wf-cell-label');
  const titleLine = node('div', 'cp-wf-title-line');
  titleLine.append(cpBuildWorkerBadge(worker.shortCode, false));
  const goalTitle = cpWorkerGoalTitle(worker);
  const titleSpan = node('span', 'cp-wf-title', goalTitle);
  titleSpan.title = goalTitle;
  titleLine.append(titleSpan);
  const roTag = cpBuildReadOnlyTag(worker);
  if (roTag) titleLine.append(roTag);
  titleLine.append(cpBuildStatusPill(state));

  const subLine = node('div', 'cp-wf-sub-line');
  const metaParts = [];
  if (worker.reassignedFromShortCode) metaParts.push('↩接替 ' + worker.reassignedFromShortCode);
  metaParts.push(cpWorkerNodeLabel(worker));
  let drillLabel = '回合概览 →';
  if (mode === 'plan') {
    const doneSteps = steps.filter(s => s.status === 'completed').length;
    metaParts.push(doneSteps + '/' + steps.length + ' 步');
    drillLabel = '全部 ' + steps.length + ' 步 →';
  } else if (mode === 'tools') {
    metaParts.push('未拆计划 · ' + tools.length + ' 次工具');
    drillLabel = '工具轨迹 →';
  } else {
    metaParts.push('纯推理回合');
    drillLabel = '回合概览 →';
  }
  const subText = node('span', 'cp-wf-sub-text', metaParts.join(' · '));
  const drillBtn = node('button', 'cp-wf-drill-link', drillLabel);
  drillBtn.type = 'button';
  drillBtn.addEventListener('click', event => {
    stopProp(event);
    cpSelectWaterfallWorker(worker.id, { openInspector: true, tab: 'steps' });
  });
  subLine.append(subText, drillBtn);
  labelCell.append(titleLine, subLine);

  // Column 2: Pure Timeline Axis Canvas (3-tier graceful degradation)
  const trackCell = node('div', 'cp-wf-cell-track');
  const trackInner = node('div', 'cp-wf-track-inner');

  let barCls = 'cp-wf-bar';
  if (state.isCritical && cpCriticalPathOnly) barCls += ' is-crit';
  if (state.isHistorical) barCls += ' ' + (state.key === 'delivered' ? 'is-delivered' : 'is-failed');
  else if (state.key === 'paused') barCls += ' is-paused';
  else if (mode === 'tools') barCls += ' is-tools';
  else if (mode === 'turn_only') barCls += ' is-turn';
  else if (!state.isStalled) barCls += ' is-running';

  const bar = node('div', barCls);
  bar.style.left = leftPct.toFixed(1) + '%';
  bar.style.width = widthPct.toFixed(1) + '%';

  if (mode === 'plan' && !state.isHistorical) {
    // Segmented step bar
    const stepCount = steps.length;
    for (let i = 0; i < stepCount; i++) {
      const s = steps[i];
      const slice = node('div', 'cp-seg-slice');
      const isActiveStep = s.status === 'in_progress' || (state.isStalled && i === (worker.currentPlan?.currentStepIndex ?? -1));
      slice.style.flex = isActiveStep ? '2' : '1';
      slice.title = (i + 1) + '. ' + s.title;
      slice.addEventListener('click', event => {
        stopProp(event);
        cpSelectWaterfallWorker(worker.id, { openInspector: true, tab: 'steps', stepIndex: i });
      });
      if (isActiveStep && state.isStalled) {
        const headSpan = node('span', 'cp-seg-active-head');
        headSpan.style.width = '28%';
        const stripe = node('span', 'cp-stall-stripe');
        const chip = node('span', 'cp-bar-chip mono tnum', '静默 ' + cpFormatDurationShort(state.silentMs));
        chip.dataset.cpLiveSilentSince = String(cpNowMs() - state.silentMs);
        stripe.append(chip);
        slice.append(headSpan, stripe);
      } else if (s.status === 'completed') {
        setClass(slice, 'cp-seg-done', true);
        if (state.isStalled) setClass(slice, 'on-stalled', true);
      } else if (s.status === 'in_progress') {
        setClass(slice, 'cp-seg-running', true);
        const hb = node('span', 'cp-bar-chip mono tnum', '♥ ' + Math.max(1, Math.floor((scale.now - Number(worker.updatedAt || scale.now)) / 1000)) + 's');
        slice.append(hb);
      }
      bar.append(slice);
    }
  } else if (state.isStalled) {
    const headSpan = node('span', 'cp-seg-active-head');
    headSpan.style.width = '30%';
    const stripe = node('span', 'cp-stall-stripe');
    const chip = node('span', 'cp-bar-chip mono tnum', '静默 ' + cpFormatDurationShort(state.silentMs));
    chip.dataset.cpLiveSilentSince = String(cpNowMs() - state.silentMs);
    stripe.append(chip);
    bar.append(headSpan, stripe);
  } else if (mode === 'turn_only' && state.isActive) {
    bar.append(node('span', 'cp-bar-chip', '纯推理回合（无计划）'));
  } else if (mode === 'tools' && state.isActive) {
    bar.append(node('span', 'cp-bar-chip mono', '工具调用 ×' + tools.length));
  } else if (state.key === 'paused') {
    bar.append(node('span', 'cp-bar-chip', '已暂停'));
  }

  const durLabel = node(
    'span',
    'cp-bar-dur mono tnum' + (state.isStalled ? ' is-err' : ''),
    cpFormatDurationShort(wDurMs),
  );
  if (state.isActive) durLabel.dataset.cpLiveSince = String(wStart);
  durLabel.style.left = Math.min(scale.axisMaxPct + 2, leftPct + widthPct + 2).toFixed(1) + '%';

  trackInner.append(bar, durLabel);
  trackCell.append(trackInner);

  // Column 3: Dedicated Action Column (Zero overlap guaranteed)
  const actCell = node('div', 'cp-wf-cell-act');
  if (state.isActive && isLocalWritable) {
    const actBtn = node(
      'button',
      'cp-act-btn' + (state.isStalled ? ' always-visible is-danger' : ''),
      state.isStalled ? '介入 ▾' : '操作 ▾',
    );
    actBtn.type = 'button';
    actBtn.dataset.cpRowActionBtn = worker.id;
    actBtn.addEventListener('click', event => {
      stopProp(event);
      cpOpenRowActionMenu(worker, actBtn);
    });
    actCell.append(actBtn);
  } else {
    const logBtn = node('button', 'cp-act-btn', '日志 →');
    logBtn.type = 'button';
    logBtn.addEventListener('click', event => {
      stopProp(event);
      selectEntity('actor', worker.id);
    });
    actCell.append(logBtn);
  }

  row.append(labelCell, trackCell, actCell);
  body.append(row);

  // Child rows for active workers (Smart Focus vs Expand All; Tier-3 has no fake child rows)
  if (!state.isActive || mode === 'turn_only') return;

  if (mode === 'plan') {
    const activeIdx = steps.findIndex(s => s.status === 'in_progress');
    const focusIdx = activeIdx >= 0 ? activeIdx : (worker.currentPlan?.currentStepIndex >= 0 ? worker.currentPlan.currentStepIndex : steps.length - 1);
    const indexes = cpDensityMode === 'all'
      ? steps.map((_, idx) => idx)
      : (focusIdx >= 0 ? [focusIdx] : []);

    for (const idx of indexes) {
      const step = steps[idx];
      if (!step) continue;
      const isFocusStep = idx === focusIdx;
      const childRow = node('div', 'cp-wf-grid cp-wf-row' + (dimByCrit ? ' is-crit-dim' : ''));
      childRow.dataset.cpWorkerId = worker.id;
      childRow.addEventListener('click', () => cpSelectWaterfallWorker(worker.id, { openInspector: true, tab: 'steps', stepIndex: idx }));

      const cLabel = node('div', 'cp-wf-cell-label is-child');
      const icon = step.status === 'completed' ? '✓'
        : step.status === 'in_progress' ? (state.isStalled ? '●' : '◉')
        : step.status === 'failed' ? '✕' : '○';
      const cTop = node('div', 'cp-wf-title-line');
      cTop.append(node('span', 'mono', icon), node('span', 'cp-wf-title', (idx + 1) + '. ' + step.title));
      cLabel.append(cTop);

      const cTrack = node('div', 'cp-wf-cell-track');
      const cInner = node('div', 'cp-wf-track-inner');
      const segW = Math.max(6, widthPct / Math.max(steps.length, 1));
      const cLeft = Math.min(scale.axisMaxPct - 6, leftPct + segW * idx);
      const cBar = node(
        'div',
        'cp-wf-bar is-compact '
          + (step.status === 'completed' ? 'is-delivered'
            : (isFocusStep && state.isStalled) ? 'is-failed'
            : step.status === 'in_progress' ? 'is-running' : 'is-paused'),
      );
      cBar.style.left = cLeft.toFixed(1) + '%';
      cBar.style.width = Math.max(6, Math.min(scale.axisMaxPct - cLeft, segW)).toFixed(1) + '%';
      if (isFocusStep && state.isStalled) {
        const stripe = node('span', 'cp-stall-stripe');
        stripe.append(node('span', 'cp-bar-chip mono tnum', '无输出 ' + cpFormatDurationShort(state.silentMs)));
        cBar.append(stripe);
      }
      cInner.append(cBar);
      cTrack.append(cInner);

      const cAct = node('div', 'cp-wf-cell-act');
      if (isFocusStep && state.isStalled && isLocalWritable) {
        const redirBtn = node('button', 'cp-act-btn always-visible', '重导');
        redirBtn.type = 'button';
        redirBtn.addEventListener('click', event => {
          stopProp(event);
          cpSelectWaterfallWorker(worker.id, { openInspector: false, focusInput: true, mode: 'interrupt' });
        });
        cAct.append(redirBtn);
      }
      childRow.append(cLabel, cTrack, cAct);
      body.append(childRow);
    }
  } else if (mode === 'tools') {
    const shownTools = cpDensityMode === 'all' ? tools.slice(-10) : tools.slice(-1);
    for (const tool of shownTools) {
      const childRow = node('div', 'cp-wf-grid cp-wf-row' + (dimByCrit ? ' is-crit-dim' : ''));
      childRow.dataset.cpWorkerId = worker.id;
      childRow.addEventListener('click', () => cpSelectWaterfallWorker(worker.id, { openInspector: true, tab: 'steps' }));

      const cLabel = node('div', 'cp-wf-cell-label is-child');
      const cTop = node('div', 'cp-wf-title-line');
      cTop.append(node('span', 'mono', '↳'), node('span', 'cp-wf-title mono', tool.name + (tool.summary ? ' · ' + tool.summary : '')));
      cLabel.append(cTop);

      const cTrack = node('div', 'cp-wf-cell-track');
      const cInner = node('div', 'cp-wf-track-inner');
      const tLeft = scale.toPct(tool.startedAt || wStart);
      const tRight = tool.endedAt ? scale.toPct(tool.endedAt) : scale.axisMaxPct;
      const cBar = node('div', 'cp-wf-bar is-compact ' + (tool.status === 'failed' ? 'is-failed' : 'is-tools'));
      cBar.style.left = tLeft.toFixed(1) + '%';
      cBar.style.width = Math.max(5, Math.min(scale.axisMaxPct - tLeft, tRight - tLeft)).toFixed(1) + '%';
      cInner.append(cBar);
      cTrack.append(cInner);

      const cAct = node('div', 'cp-wf-cell-act');
      childRow.append(cLabel, cTrack, cAct);
      body.append(childRow);
    }
  }
}

/* ==================== Header Master Plan Popover & Bottleneck Jump ==================== */

function cpSyncDrawerHeaderControls(target) {
  const mpWrap = $('master-plan-wrap');
  const mpFill = $('master-plan-fill');
  const mpText = $('master-plan-text');
  const mpPopover = $('master-plan-popover');
  const bnBtn = $('bottleneck-jump-btn');

  if (!target || target.kind !== 'business') {
    if (mpWrap) mpWrap.hidden = true;
    if (mpPopover) mpPopover.hidden = true;
    cpMasterPlanOpen = false;
    if (bnBtn) bnBtn.hidden = true;
    cpSyncTopbarStates(target);
    return;
  }

  const prog = cpComputeBusinessProgress(target.biz);
  if (mpWrap) mpWrap.hidden = prog.total === 0;
  if (mpFill) mpFill.style.width = prog.pct + '%';
  if (mpText) mpText.textContent = prog.done + '/' + prog.total + ' (' + prog.pct + '%)';

  if (mpPopover) {
    mpPopover.hidden = !cpMasterPlanOpen;
    if (cpMasterPlanOpen) cpRenderMasterPlanPopover(target.biz, prog, mpPopover);
  }

  if (bnBtn) {
    if (prog.bottleneck) {
      bnBtn.hidden = false;
      bnBtn.textContent = '⚠ 瓶颈 ' + prog.bottleneck.worker.shortCode + ' 静默 ' + cpFormatDurationShort(prog.bottleneck.state.silentMs);
      bnBtn.dataset.cpBottleneckWorker = prog.bottleneck.worker.id;
    } else {
      bnBtn.hidden = true;
    }
  }

  cpSyncTopbarStates(target);
}

function cpRenderMasterPlanPopover(biz, prog, container) {
  const frag = document.createDocumentFragment();
  const head = node('div', 'cp-stats-panel-head');
  head.append(
    node('span', '', '任务整体计划（' + prog.done + '/' + prog.total + ' · ' + prog.pct + '%）'),
    node('span', 'meta-muted', '点击条目定位轨道'),
  );
  frag.append(head);

  for (const w of prog.workers) {
    const st = cpClassifyWorkerState(w);
    const row = node('div', 'cp-stats-row');
    row.style.cursor = 'pointer';
    const left = node('div', 'cp-wf-title-line');
    left.append(cpBuildWorkerBadge(w.shortCode, true), node('span', 'cp-wf-title', cpWorkerGoalTitle(w)));
    row.append(left, cpBuildStatusPill(st));
    row.addEventListener('click', () => {
      cpMasterPlanOpen = false;
      const pop = $('master-plan-popover');
      if (pop) pop.hidden = true;
      cpSelectWaterfallWorker(w.id, { openInspector: true, tab: 'steps' });
    });
    frag.append(row);
  }

  const foot = node('div', 'cp-stats-row');
  const pinBtn = node('button', 'cp-wf-drill-link', '在右侧检视栏固定查看整体计划 →');
  pinBtn.type = 'button';
  pinBtn.addEventListener('click', () => {
    cpMasterPlanOpen = false;
    const pop = $('master-plan-popover');
    if (pop) pop.hidden = true;
    cpSelectWaterfallWorker('__root__', { openInspector: true, tab: 'steps' });
  });
  foot.append(pinBtn);
  frag.append(foot);
  container.replaceChildren(frag);
}

function cpSyncTopbarStates(target) {
  // Coordinator mode button active highlight
  const coordBtn = $('mode-coord-btn');
  if (coordBtn) {
    const isCoordOpen = Boolean(viewMode === 'panorama' && target?.kind === 'actor' && target.actor?.role === 'coordinator');
    setClass(coordBtn, 'active', isCoordOpen);
    if (typeof coordBtn.setAttribute === 'function') coordBtn.setAttribute('aria-selected', String(isCoordOpen));
  }

  // Delivery batch quick status pill in topbar
  const delBtn = $('delivery-quick-btn');
  const delCount = $('delivery-quick-count');
  if (delBtn) {
    const allQueues = Array.isArray(snapshot?.deliveryQueues) ? snapshot.deliveryQueues : [];
    const queues = projectFilter ? allQueues.filter(q => q.projectId === projectFilter) : allQueues;
    const totalPending = queues.reduce((sum, q) => sum + Number(q.totalPendingCount || 0), 0);
    const totalReady = queues.reduce((sum, q) => sum + Number(q.readyGroupCount || 0), 0);
    delBtn.hidden = totalPending <= 0;
    setClass(delBtn, 'accumulating', totalPending > 0 && totalReady <= 0);
    if (delCount) {
      delCount.textContent = totalReady > 0 ? (totalReady + '/' + totalPending) : String(totalPending);
    }
  }

  if (typeof btaSyncTopbarPill === 'function') {
    btaSyncTopbarPill();
  }
}

/* ==================== Floating Row Intervention Menu & Reassign Handoff Modal ==================== */

function cpCloseRowActionMenu() {
  cpRowMenuWorkerId = '';
  const menu = $('cp-row-action-menu');
  if (menu) {
    menu.hidden = true;
    menu.replaceChildren();
  }
}

function cpOpenRowActionMenu(worker, anchorEl) {
  const menu = $('cp-row-action-menu');
  if (!menu || !worker) return;
  if (!menu.hidden && cpRowMenuWorkerId === worker.id) {
    cpCloseRowActionMenu();
    return;
  }
  cpRowMenuWorkerId = worker.id;
  const st = cpClassifyWorkerState(worker);
  const frag = document.createDocumentFragment();

  const head = node('div', 'cp-row-action-head');
  head.append(cpBuildWorkerBadge(worker.shortCode, true), node('span', '', cpWorkerNodeLabel(worker) + ' · ' + st.label));
  frag.append(head);

  const addItem = (label, cls, onClick) => {
    const btn = node('button', 'cp-row-menu-item' + (cls ? ' ' + cls : ''), label);
    btn.type = 'button';
    btn.addEventListener('click', event => {
      stopProp(event);
      cpCloseRowActionMenu();
      onClick();
    });
    frag.append(btn);
  };

  addItem('⚡ 轮中热插话（步骤边界注入）', '', () => {
    cpSelectWaterfallWorker(worker.id, { openInspector: false, focusInput: true, mode: 'steer' });
  });
  addItem('⑂ /btw 只读旁支追问', '', () => {
    cpSelectWaterfallWorker(worker.id, { openInspector: false, focusInput: true, mode: 'btw' });
  });
  if (worker.status === 'paused') {
    addItem('▶ 恢复该 Worker 执行', '', () => void controlActorCommand(worker, 'resume'));
  } else {
    addItem('⏸ 暂停该 Worker 执行', 'is-warn', () => void controlActorCommand(worker, 'pause'));
  }
  addItem('⇄ 切换节点改派（带交接包）', '', () => {
    cpOpenReassignModal(worker);
  });
  addItem('↗ 打开完整实时日志流', '', () => {
    selectEntity('actor', worker.id);
  });

  menu.replaceChildren(frag);
  menu.hidden = false;
  const rect = cpSafeRect(anchorEl);
  const vw = getViewportWidth();
  const left = Math.max(12, Math.min(vw - 230, rect.right - 214));
  const top = Math.max(56, rect.bottom + 6);
  if (menu.style) {
    menu.style.left = left + 'px';
    menu.style.top = top + 'px';
  }
}

function cpCollectAvailableNodes(sourceWorker) {
  const currentNode = cpWorkerNodeLabel(sourceWorker);
  const map = new Map();
  const profiles = Array.isArray(snapshot?.workerProfiles) ? snapshot.workerProfiles : [];
  for (const p of profiles) {
    const nodeName = p.node || 'local';
    if (!map.has(nodeName)) {
      map.set(nodeName, {
        node: nodeName,
        profileName: p.name,
        label: nodeName === 'local' ? '本机 (local)' : nodeName,
        backend: p.backend,
        model: p.model || '',
        isCurrent: nodeName === currentNode || (nodeName === 'local' && currentNode === '本机'),
      });
    }
  }
  if (!map.has('local')) {
    map.set('local', {
      node: 'local',
      profileName: undefined,
      label: '本机 (local)',
      backend: sourceWorker?.execution?.backend || 'agy',
      model: sourceWorker?.execution?.model || '',
      isCurrent: currentNode === '本机' || currentNode === 'local',
    });
  }
  const reliabilityList = snapshot?.stats?.buckets?.['7d']?.nodes || [];
  const relByNode = new Map(reliabilityList.map(r => [r.node, r]));
  return [...map.values()].map(item => {
    const rel = relByNode.get(item.node) || (item.node === 'local' ? relByNode.get('本地') : null);
    return {
      ...item,
      reliabilityRate: rel ? rel.successRatePct : null,
      stalledCount: rel ? rel.stallCount : 0,
    };
  });
}

function cpOpenReassignModal(worker) {
  if (!worker) return;
  cpReassignOpen = true;
  cpReassignWorkerId = worker.id;
  cpReassignCarryHandoff = true;
  cpReassignNote = '';
  cpReassignBusy = false;
  const nodes = cpCollectAvailableNodes(worker);
  const preferred = nodes.find(n => !n.isCurrent) || nodes[0];
  cpReassignSelectedNode = preferred ? preferred.node : 'local';
  cpRenderReassignModal();
}

function cpCloseReassignModal() {
  cpReassignOpen = false;
  cpReassignWorkerId = '';
  const backdrop = $('reassign-modal-backdrop');
  if (backdrop) backdrop.hidden = true;
}

function cpRenderReassignModal() {
  const backdrop = $('reassign-modal-backdrop');
  if (!backdrop) return;
  backdrop.hidden = !cpReassignOpen;
  if (!cpReassignOpen) return;

  const worker = taskMap().get(cpReassignWorkerId) || null;
  const badgeEl = $('reassign-source-badge');
  const titleEl = $('reassign-modal-title');
  const bodyEl = $('reassign-modal-body');
  const confirmBtn = $('reassign-modal-confirm');
  if (!worker || !bodyEl) return;

  const shortCode = cpWorkerShortCode(worker, 0);
  if (badgeEl) {
    badgeEl.className = 'cp-w-badge mono ' + cpBadgeColorClass(shortCode);
    badgeEl.textContent = shortCode;
  }
  if (titleEl) {
    titleEl.textContent = '改派 ' + shortCode + ' · ' + cpWorkerGoalTitle(worker);
  }
  if (confirmBtn) {
    confirmBtn.disabled = cpReassignBusy || !cpReassignSelectedNode;
    confirmBtn.textContent = cpReassignBusy ? '正在移交现场并创建接替轨道…' : '确认改派并移交现场';
  }

  const frag = document.createDocumentFragment();
  const nodes = cpCollectAvailableNodes(worker);

  const nodeSec = node('div', 'cp-stats-panel');
  nodeSec.append(node('div', 'cp-stats-panel-head', '① 选择目标执行节点'));
  for (const item of nodes) {
    const choice = node('div', 'cp-node-choice' + (cpReassignSelectedNode === item.node ? ' is-picked' : ''));
    const left = node('div', '');
    left.append(
      node('strong', 'mono', item.label + (item.isCurrent ? '（当前节点）' : '')),
      node('div', 'cp-kpi-sub', [item.backend, item.model].filter(Boolean).join(' · ') || '默认模型配置'),
    );
    const rightText = item.reliabilityRate != null
      ? ('近 7 天可靠率 ' + item.reliabilityRate + '%' + (item.stalledCount > 0 ? ' · 静默 ' + item.stalledCount : ''))
      : (item.isCurrent ? '当前所在' : '可用节点');
    choice.append(left, node('span', 'micro-pill ' + (item.isCurrent ? 'warn' : 'ok'), rightText));
    choice.addEventListener('click', () => {
      cpReassignSelectedNode = item.node;
      cpRenderReassignModal();
    });
    nodeSec.append(choice);
  }
  frag.append(nodeSec);

  // Handoff Bundle Preview
  const handoffSec = node('div', 'cp-handoff-box');
  const handoffTitle = node('div', 'cp-snap-section-title');
  handoffTitle.append(
    node('strong', '', '📦 自动随行「失败改派交接包」'),
    node('span', 'mono', shortCode + ' → 新接替轨道'),
  );
  const st = cpClassifyWorkerState(worker);
  const errSummary = st.isStalled
    ? ('原节点 ' + cpWorkerNodeLabel(worker) + ' 连续静默 ' + cpFormatDurationShort(st.silentMs) + '，中断释放后移交后续步骤')
    : (conciseActorSummary(worker) || '将原轨道已生成上下文与执行结论交接至新节点继续推进');
  const artifactCount = (worker.display?.artifacts || []).length;
  handoffSec.append(
    handoffTitle,
    node('div', '', '• 现场摘要：' + errSummary),
    node('div', '', '• 继承产物：' + (artifactCount > 0 ? artifactCount + ' 项托管产物路径将自动带入新 Worker' : '自动带入已有交付引用与上下文清单')),
  );
  const chkWrap = node('label', 'cp-wf-title-line');
  const chk = document.createElement('input');
  chk.type = 'checkbox';
  chk.checked = cpReassignCarryHandoff;
  chk.addEventListener('change', () => { cpReassignCarryHandoff = Boolean(chk.checked); });
  chkWrap.append(chk, node('span', '', '启用失败改派交接包（强烈建议保留，避免新节点重复踩坑）'));
  handoffSec.append(chkWrap);
  frag.append(handoffSec);

  // Optional note
  const noteInput = node('textarea', 'decision-note-input');
  noteInput.rows = 2;
  noteInput.value = cpReassignNote;
  noteInput.placeholder = '可选：给新接替轨道补充避坑指示（例如：跳过前 3 步基线采集，直接从第 4 步续跑）…';
  noteInput.addEventListener('input', () => { cpReassignNote = noteInput.value; });
  frag.append(noteInput);

  bodyEl.replaceChildren(frag);
}

async function cpSubmitReassignWorker() {
  if (!isLocalWritable || cpReassignBusy || !cpReassignWorkerId) return;
  const worker = taskMap().get(cpReassignWorkerId);
  const nodes = cpCollectAvailableNodes(worker);
  const chosen = nodes.find(n => n.node === cpReassignSelectedNode);
  cpReassignBusy = true;
  cpRenderReassignModal();
  try {
    const response = await commandFetch('/api/v1/actors/' + encodeURIComponent(cpReassignWorkerId) + '/reassign', {
      method: 'POST',
      body: JSON.stringify({
        targetNode: cpReassignSelectedNode,
        ...(chosen?.backend === 'codex' || chosen?.backend === 'agy' ? { targetBackend: chosen.backend } : {}),
        ...(chosen?.model ? { targetModel: chosen.model } : {}),
        carryHandoffBundle: cpReassignCarryHandoff,
        ...(cpReassignNote.trim() ? { reason: cpReassignNote.trim() } : {}),
      }),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload?.error || ('改派失败 · HTTP ' + response.status));
    cpCloseReassignModal();
    const nextTaskId = payload?.newTaskId || payload?.successorTaskId || '';
    if (nextTaskId) {
      cpSelectedWorkerId = nextTaskId;
      cpStartupSnapshotOpen.set(nextTaskId, true);
    }
    showToast('已生成接替轨道并移交失败现场交接包');
    await refresh(true);
    if (nextTaskId) {
      setRightInspector('file', true);
      cpRenderStartupSnapshot(resolveDrawerTarget());
    }
  } catch (error) {
    showToast(error?.message || String(error));
  } finally {
    cpReassignBusy = false;
    if (cpReassignOpen) cpRenderReassignModal();
  }
}

/* ==================== Right Inspector: Steps/Tools/Turn Drilldown + Collapsible Startup Snapshot ==================== */

function cpResolveInspectedWorker(target) {
  if (!target) return null;
  if (target.kind === 'actor') return target.actor;
  const workers = cpOrderedBizWorkers(target.biz);
  if (!workers.length) return null;
  if (cpSelectedWorkerId === '__root__') return null;
  return workers.find(w => w.id === cpSelectedWorkerId) || workers.find(w => cpClassifyWorkerState(w).isActive) || workers[workers.length - 1];
}

function cpRenderRightStepsPanel(target) {
  const labelEl = $('rinsp-steps-label');
  const countEl = $('rinsp-steps-count');
  const headEl = $('rinsp-steps-head');
  const bodyEl = $('rinsp-steps-body');
  if (!headEl || !bodyEl) return;

  if (!target) {
    if (labelEl) labelEl.textContent = '步骤明细';
    if (countEl) countEl.hidden = true;
    headEl.replaceChildren();
    bodyEl.replaceChildren(node('div', 'rinsp-empty', '选择任务或 Worker 轨道后可查看执行步骤与诊断明细。'));
    return;
  }

  // Root TASK master plan view
  if (target.kind === 'business' && cpSelectedWorkerId === '__root__') {
    const prog = cpComputeBusinessProgress(target.biz);
    if (labelEl) labelEl.textContent = '整体计划';
    if (countEl) {
      countEl.hidden = prog.total <= 0;
      countEl.textContent = prog.done + '/' + prog.total;
    }
    const hFrag = document.createDocumentFragment();
    const hTop = node('div', 'cp-wf-title-line');
    hTop.append(cpBuildWorkerBadge('TASK', false), node('strong', '', '业务任务整体计划'));
    hFrag.append(hTop, node('div', 'cp-kpi-sub', '总体进度 ' + prog.done + '/' + prog.total + ' (' + prog.pct + '%) · 点击任意阶段进入单轨明细'));
    headEl.replaceChildren(hFrag);

    const bFrag = document.createDocumentFragment();
    for (const w of prog.workers) {
      const st = cpClassifyWorkerState(w);
      const card = node('div', 'cp-step-card');
      const top = node('div', 'cp-step-card-top');
      const left = node('div', 'cp-wf-title-line');
      left.append(cpBuildWorkerBadge(w.shortCode, true), node('strong', 'cp-wf-title', cpWorkerGoalTitle(w)));
      top.append(left, cpBuildStatusPill(st));
      card.append(top, node('div', 'cp-kpi-sub', cpWorkerNodeLabel(w) + ' · ' + (conciseActorSummary(w) || st.label)));
      card.addEventListener('click', () => cpSelectWaterfallWorker(w.id, { openInspector: true, tab: 'steps' }));
      bFrag.append(card);
    }
    bodyEl.replaceChildren(bFrag);
    return;
  }

  const worker = cpResolveInspectedWorker(target);
  if (!worker) {
    if (labelEl) labelEl.textContent = '步骤明细';
    if (countEl) countEl.hidden = true;
    headEl.replaceChildren();
    bodyEl.replaceChildren(node('div', 'rinsp-empty', '当前任务尚未委派执行轨道。'));
    return;
  }

  const mode = cpResolveWorkerMode(worker);
  const state = cpClassifyWorkerState(worker);
  const steps = Array.isArray(worker.currentPlan?.steps) ? worker.currentPlan.steps : [];
  const tools = Array.isArray(worker.toolSpans) ? worker.toolSpans : [];

  if (labelEl) {
    labelEl.textContent = mode === 'plan' ? '步骤明细' : mode === 'tools' ? '工具轨迹' : '回合概览';
  }
  if (countEl) {
    const n = mode === 'plan' ? steps.length : mode === 'tools' ? tools.length : 0;
    countEl.hidden = n <= 0;
    countEl.textContent = String(n);
  }

  const hFrag = document.createDocumentFragment();
  const hTop = node('div', 'cp-wf-title-line');
  hTop.append(cpBuildWorkerBadge(cpWorkerShortCode(worker, 0), false), node('strong', 'cp-wf-title', cpWorkerGoalTitle(worker)));
  const ro = cpBuildReadOnlyTag(worker);
  if (ro) hTop.append(ro);
  hTop.append(cpBuildStatusPill(state));
  hFrag.append(
    hTop,
    node('div', 'cp-kpi-sub mono', [worker.execution?.backend || worker.threadBackend || 'agent', cpWorkerNodeLabel(worker), state.isStalled ? ('静默 ' + cpFormatDurationShort(state.silentMs)) : ''].filter(Boolean).join(' · ')),
  );
  headEl.replaceChildren(hFrag);

  const bFrag = document.createDocumentFragment();

  // Stall Diagnostic Card with Direct One-Click Intervention
  if (state.isStalled) {
    const diag = node('div', 'cp-handoff-box');
    const dTitle = node('div', 'cp-snap-section-title');
    dTitle.append(node('strong', '', '当前卡顿诊断'), node('span', 'mono tnum', cpFormatDurationShort(state.silentMs)));
    diag.append(
      dTitle,
      node('div', '', worker.currentPlan?.stallDetail || '该轨道已超过静默阈值且无新工具输出，可直接中断重导或改派至其他空闲节点。'),
    );
    if (isLocalWritable) {
      const actRow = node('div', 'cp-custom-decision-row');
      const redirBtn = node('button', 'cp-act-btn always-visible is-danger', '中断并重导');
      redirBtn.type = 'button';
      redirBtn.addEventListener('click', () => cpSelectWaterfallWorker(worker.id, { openInspector: false, focusInput: true, mode: 'interrupt' }));
      const reasBtn = node('button', 'cp-act-btn always-visible', '改派空闲节点');
      reasBtn.type = 'button';
      reasBtn.addEventListener('click', () => cpOpenReassignModal(worker));
      actRow.append(redirBtn, reasBtn);
      diag.append(actRow);
    }
    bFrag.append(diag);
  }

  if (mode === 'plan') {
    for (let i = 0; i < steps.length; i++) {
      const s = steps[i];
      const isFocus = i === cpSelectedStepIndex || s.status === 'in_progress';
      const card = node('div', 'cp-step-card' + (isFocus ? ' is-focus' : ''));
      const icon = s.status === 'completed' ? '✓' : s.status === 'in_progress' ? '●' : s.status === 'failed' ? '✕' : '○';
      const top = node('div', 'cp-step-card-top');
      top.append(
        node('span', '', icon + ' ' + (i + 1) + '. ' + s.title),
        node('span', 'mono tnum cp-kpi-sub', s.status === 'completed' ? '已完成' : s.status === 'in_progress' ? '进行中' : s.status === 'failed' ? '异常' : '待执行'),
      );
      const barBg = node('div', 'cp-step-bar-bg');
      const fill = node('div', 'cp-step-bar-fill' + (s.status === 'in_progress' ? ' is-running' : s.status === 'failed' ? ' is-failed' : ''));
      fill.style.left = '0%';
      fill.style.width = s.status === 'completed' ? '100%' : s.status === 'in_progress' ? '64%' : '0%';
      barBg.append(fill);
      card.append(top, barBg);
      card.addEventListener('click', () => { cpSelectedStepIndex = i; cpRenderRightStepsPanel(target); });
      bFrag.append(card);
    }
  } else if (mode === 'tools') {
    bFrag.append(node('div', 'cp-kpi-sub', '该 Worker 未主动上报分步计划，已自动切换为真实工具调用轨迹（' + tools.length + ' 条）。'));
    for (const tool of tools.slice().reverse().slice(0, 30)) {
      const card = node('div', 'cp-step-card');
      const top = node('div', 'cp-step-card-top');
      top.append(
        node('strong', 'mono', tool.name),
        node('span', 'mono tnum cp-kpi-sub', tool.status === 'running' ? '运行中' : tool.status === 'failed' ? '失败' : cpFormatDurationShort(tool.durationMs || 0)),
      );
      card.append(top);
      if (tool.summary) card.append(node('div', 'cp-kpi-sub mono', tool.summary));
      bFrag.append(card);
    }
  } else {
    const infoCard = node('div', 'cp-step-card');
    infoCard.append(
      node('strong', '', '纯推理 / 自由推进回合'),
      node('div', 'cp-kpi-sub', '该 Worker 当前未上报结构化计划步骤，也尚未产生持久工具调用记录；系统不伪造假步骤。'),
    );
    const jumpLogBtn = node('button', 'cp-wf-drill-link', '前往该 Worker 实时日志流 →');
    jumpLogBtn.type = 'button';
    jumpLogBtn.addEventListener('click', () => selectEntity('actor', worker.id));
    infoCard.append(jumpLogBtn);
    bFrag.append(infoCard);
  }

  bodyEl.replaceChildren(bFrag);
}

function cpRenderStartupSnapshot(target) {
  const wrap = $('rinsp-startup-snapshot');
  if (!wrap) return;
  const worker = cpResolveInspectedWorker(target);
  const dc = worker?.dispatchContext || null;
  if (!worker || !dc) {
    wrap.hidden = true;
    wrap.replaceChildren();
    return;
  }

  const code = cpWorkerShortCode(worker, 0);
  const hasHandoff = Boolean(dc.predecessor);
  const isOpen = Boolean(cpStartupSnapshotOpen.get(worker.id));

  wrap.hidden = false;
  setClass(wrap, 'has-handoff', hasHandoff);

  const frag = document.createDocumentFragment();
  const toggleBtn = node('button', 'cp-snap-toggle');
  toggleBtn.type = 'button';
  toggleBtn.setAttribute('aria-expanded', String(isOpen));
  const left = node('span', 'cp-wf-title-line');
  left.append(
    node('span', '', (isOpen ? '▾ ' : '▸ ') + '启动背景快照'),
    cpBuildWorkerBadge(code, true),
    node('span', 'cp-ro-tag', dc.accessMode === 'read-only' ? '只读' : '可读写'),
  );
  if (hasHandoff) {
    const predCode = worker.predecessorHandoff?.shortCode || worker.reassignedFromShortCode || formatShortId(dc.predecessor.taskId);
    const predTag = node('span', 'micro-pill warn', '含 ' + predCode + ' 交接包');
    left.append(predTag);
  }
  toggleBtn.append(left, node('span', 'cp-kpi-sub', isOpen ? '收起' : '展开'));
  toggleBtn.addEventListener('click', () => {
    cpStartupSnapshotOpen.set(worker.id, !isOpen);
    cpRenderStartupSnapshot(resolveDrawerTarget());
  });
  frag.append(toggleBtn);

  if (isOpen) {
    const body = node('div', 'cp-snap-body');

    if (dc.predecessor) {
      const handoff = worker.predecessorHandoff || dc.predecessor;
      const hBox = node('div', 'cp-handoff-box');
      const hHead = node('div', 'cp-snap-section-title');
      hHead.append(
        node('strong', '', '📦 失败改派交接包'),
        node('span', 'mono', (handoff.shortCode || worker.reassignedFromShortCode || formatShortId(dc.predecessor.taskId)) + ' · ' + dc.predecessor.outcome),
      );
      hBox.append(hHead);
      if (handoff.node) hBox.append(node('div', '', '原执行节点：' + handoff.node));
      if (handoff.errorSummary) hBox.append(node('div', '', '失败 / 卡顿摘要：' + handoff.errorSummary));
      if (Array.isArray(handoff.carriedArtifacts) && handoff.carriedArtifacts.length) {
        hBox.append(node('div', 'mono', '继承产物：' + handoff.carriedArtifacts.join('、')));
      }
      body.append(hBox);
    }

    if (dc.brief) {
      const briefSec = node('div', '');
      const bHead = node('div', 'cp-snap-section-title');
      bHead.append(node('span', '', '结构化交办单'), node('span', 'mono', 'brief'));
      briefSec.append(bHead);
      if (dc.brief.goal) briefSec.append(node('div', '', '目标：' + dc.brief.goal));
      const criteria = Array.isArray(dc.brief.acceptanceCriteria) ? dc.brief.acceptanceCriteria
        : (Array.isArray(dc.brief.acceptance) ? dc.brief.acceptance : []);
      for (const item of criteria) {
        briefSec.append(node('div', 'cp-kpi-sub', '☐ ' + item));
      }
      const bounds = Array.isArray(dc.brief.boundaries) ? dc.brief.boundaries
        : (Array.isArray(dc.brief.constraints) ? dc.brief.constraints : []);
      if (bounds.length) {
        briefSec.append(node('div', 'cp-kpi-sub', '约束边界：' + bounds.join('；')));
      }
      body.append(briefSec);
    }

    const ctxSec = node('div', '');
    const cHead = node('div', 'cp-snap-section-title');
    cHead.append(node('span', '', '派发上下文清单'), node('span', 'mono', dc.assembledAt ? formatExactTime(dc.assembledAt) : ''));
    ctxSec.append(cHead);
    const items = [];
    if (dc.issue) {
      items.push('一手 Issue：' + dc.issue.repository + '#' + dc.issue.number + '（含 ' + dc.issue.commentsIncluded + ' 条评论）');
    }
    if (dc.manualSourceIncluded || dc.forwardedImageCount > 0) {
      items.push('用户原始素材：' + (dc.manualSourceIncluded ? '直附原话' : '') + (dc.forwardedImageCount > 0 ? (' · 原图 ' + dc.forwardedImageCount + ' 张') : ''));
    }
    if (Array.isArray(dc.overrideKeys) && dc.overrideKeys.length) {
      items.push('置顶用户覆盖口径：' + dc.overrideKeys.join('、'));
    }
    if (dc.workerPromptPath) {
      items.push('项目 Worker 规范：' + dc.workerPromptPath);
    }
    if (dc.recordPolicy) {
      items.push('上下文配额：最多 ' + dc.recordPolicy.workerRecordLimit + ' 条记录（置顶 ' + dc.recordPolicy.workerPinnedRecordLimit + ' · 单条 ' + dc.recordPolicy.recordTextLimit + ' 字）');
    }
    for (const line of items) {
      ctxSec.append(node('div', 'cp-kpi-sub', '• ' + line));
    }
    body.append(ctxSec);
    frag.append(body);
  }

  wrap.replaceChildren(frag);
}

/* ==================== Composer Target Badge, Mid-Turn Steer Status & /btw Toggle ==================== */

function cpSetComposerMode(mode) {
  cpComposerMode = mode === 'btw' ? 'btw' : 'steer';
  composerInterruptCurrentTurn = false;
  cpSyncComposerVisuals(resolveDrawerTarget());
}

function cpSyncComposerVisuals(target) {
  const chip = $('composer-target-chip');
  const btwBtn = $('composer-btw-toggle');
  const statusBar = $('composer-status-bar');
  const box = $('composer-box');
  const input = $('composer-input');
  const sendBtn = $('composer-send-btn');

  const activeActor = composerTargetId ? taskMap().get(composerTargetId) : (target?.kind === 'actor' ? target.actor : null);
  const code = activeActor ? cpWorkerShortCode(activeActor, 0) : '';
  if (chip) {
    if (activeActor) {
      chip.hidden = false;
      chip.className = 'cp-composer-target-chip cp-w-badge mono ' + cpBadgeColorClass(code);
      chip.textContent = code;
    } else {
      chip.hidden = true;
    }
  }

  const isBtw = cpComposerMode === 'btw';
  if (btwBtn) {
    setClass(btwBtn, 'is-active', isBtw);
    btwBtn.setAttribute('aria-pressed', String(isBtw));
    btwBtn.disabled = Boolean(composerSending);
  }

  const isRunning = Boolean(activeActor && (activeActor.executionStatus === 'running' || activeActor.status === 'running'));
  const exec = activeActor?.execution || null;
  const supportsSteer = exec?.supportsMidTurnSteer !== false;
  const defersOnNativeReq = exec ? (exec.defersSteerDuringNativeRequest !== false && exec.backend !== 'codex') : true;
  const hasBlockingReq = Boolean(activeActor && Array.isArray(activeActor.requests) && activeActor.requests.some(r => r && r.isBlocking !== false));

  let statusTone = '';
  let statusText = '';
  let placeholder = activeActor
    ? ('直接输入指令给 ' + (code || '当前代理') + '…（运行中自动热插话 · /btw 旁支）')
    : '当前无可发送对象';
  let sendTitle = '发送 (Enter)';

  if (isBtw) {
    statusTone = 'is-btw';
    statusText = '⑂ 只读旁支追问模式 · 独立回答问题，不会注入或打扰 ' + (code || '当前代理') + ' 主回合';
    placeholder = '提出只读旁支追问（不干扰当前主回合，点击上方 /btw 可退出）…';
    sendTitle = '发送只读旁支追问 (Enter)';
  } else if (isRunning && hasBlockingReq && defersOnNativeReq) {
    statusTone = 'is-approval';
    statusText = '⏳ 当前正等待原生审批或提问回答，新消息将自动安全排队并在处理完成后立即热注入';
    placeholder = '输入后续补充指令（将在审批完成后自动热注入 ' + (code || '当前代理') + '）…';
    sendTitle = '排队待审批后热注入 (Enter)';
  } else if (isRunning && !supportsSteer) {
    statusTone = 'is-legacy';
    statusText = '📥 当前节点暂不支持轮中热插话，新消息将在本轮结束后自动送达';
    placeholder = '输入指令（本轮结束后自动送达 ' + (code || '当前代理') + '）…';
    sendTitle = '入队等待本轮结束送达 (Enter)';
  } else if (isRunning) {
    statusTone = 'is-steer';
    statusText = '⚡ 热插话就绪 · 回车即在当前步骤边界动态注入 ' + (code || '当前代理') + '，不中断正在运行的工具';
    placeholder = '直接输入纠偏或补充要求，回车即可在步骤边界热注入 ' + (code || '当前代理') + '…';
    sendTitle = '轮中热插话发送 (Enter)';
  }

  if (statusBar) {
    statusBar.hidden = !statusText;
    statusBar.className = 'cp-composer-status' + (statusTone ? ' ' + statusTone : '');
    statusBar.textContent = statusText;
  }
  if (box) {
    setClass(box, 'is-btw', statusTone === 'is-btw');
    setClass(box, 'is-approval', statusTone === 'is-approval');
  }
  if (input && activeActor) {
    input.placeholder = placeholder;
  }
  if (sendBtn) {
    sendBtn.title = sendTitle;
  }
}

/* ==================== Rules Modal Collapsible Advanced Worker Governance ==================== */

function cpRenderIntakeAdvancedGovernance() {
  const host = $('intake-advanced-governance');
  if (!host) return;
  const gov = snapshot?.workerGovernance || {
    workerRecordLimit: 12,
    workerPinnedRecordLimit: 4,
    recordTextLimit: 1200,
    autoHandoffBundle: true,
    readOnlyEnforcement: 'default_for_research',
    workerPromptSource: '项目级 Worker 规范自动按需注入',
  };

  const frag = document.createDocumentFragment();
  const btn = node('button', 'cp-intake-adv-toggle');
  btn.type = 'button';
  btn.setAttribute('aria-expanded', String(cpIntakeAdvOpen));
  btn.append(
    node('span', '', (cpIntakeAdvOpen ? '▾ ' : '▸ ') + '高级：Worker 上下文配额与失败交接治理（默认折叠）'),
    node('span', 'micro-pill neutral', '热生效配置'),
  );
  btn.addEventListener('click', () => {
    cpIntakeAdvOpen = !cpIntakeAdvOpen;
    cpRenderIntakeAdvancedGovernance();
  });
  frag.append(btn);

  if (cpIntakeAdvOpen) {
    const body = node('div', 'cp-intake-adv-body');
    body.append(
      node('div', '', '• 上下文配额护栏：单 Worker 最多携带 ' + gov.workerRecordLimit + ' 条业务记录（置顶 ' + gov.workerPinnedRecordLimit + ' 条，单条上限 ' + gov.recordTextLimit + ' 字），防止长上下文污染。'),
      node('div', '', '• 失败改派交接包：' + (gov.autoHandoffBundle ? '已开启（改派时自动打包前驱报错线索与已有产物）' : '已关闭')),
      node('div', '', '• 只读沙箱策略：调研与排查类 Worker 默认受限于只读工作区（界面标注「只读」标签）。'),
      node('div', '', '• 项目 Worker 规范来源：' + gov.workerPromptSource),
    );
    frag.append(body);
  }
  host.replaceChildren(frag);
}

/* ==================== Decision Card: Custom Plan + Editable GitHub Assignee Combobox ==================== */

async function cpFetchGitHubAssignees(projectId, repo, forceRefresh) {
  const cacheKey = (projectId || '') + '::' + (repo || '');
  const existing = cpGithubAssigneesCache.get(cacheKey);
  if (!forceRefresh && existing && !existing.loading && (cpNowMs() - existing.loadedAt) < 55000) {
    return existing;
  }
  const state = { loading: true, items: existing?.items || [], source: existing?.source || '', error: '', loadedAt: existing?.loadedAt || 0 };
  cpGithubAssigneesCache.set(cacheKey, state);
  try {
    const qs = new URLSearchParams();
    if (projectId) qs.set('projectId', projectId);
    if (repo) qs.set('repo', repo);
    if (forceRefresh) qs.set('refresh', '1');
    const resp = await fetch('/api/v1/github/assignees?' + qs.toString());
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(data?.error || ('HTTP ' + resp.status));
    const next = {
      loading: false,
      items: Array.isArray(data.assignees) ? data.assignees : [],
      source: data.source || 'github',
      error: '',
      loadedAt: cpNowMs(),
    };
    cpGithubAssigneesCache.set(cacheKey, next);
    return next;
  } catch (error) {
    const failed = {
      loading: false,
      items: existing?.items || [],
      source: 'error',
      error: error?.message || String(error),
      loadedAt: cpNowMs(),
    };
    cpGithubAssigneesCache.set(cacheKey, failed);
    return failed;
  }
}

async function cpReassignDecisionIssueCommand(decision, assignee, note) {
  if (!isLocalWritable || !decision) return false;
  const clean = String(assignee || '').trim().replace(/^@+/, '');
  if (!clean) {
    showToast('请先输入或选择要转派的 GitHub 人员');
    return false;
  }
  const cmdKey = 'dec:' + decision.id;
  if (inFlightCommands.has(cmdKey)) return false;
  inFlightCommands.add(cmdKey);
  renderOverview(true);
  if (selectedEntity) { decisionViewKey = null; renderDrawer(); }
  if (viewMode === 'focus') renderFocusInbox(true);
  try {
    const resp = await commandFetch('/api/v1/decisions/' + encodeURIComponent(decision.id) + '/reassign', {
      method: 'POST',
      body: JSON.stringify({
        expectedVersion: decision.version,
        assignee: clean,
        ...(note ? { note } : {}),
        resolveDecision: true,
      }),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      showToast(data?.error || ('转派失败 · HTTP ' + resp.status));
      return false;
    }
    decisionDrafts.delete(decision.id);
    cpDecisionCustomDrafts.delete(decision.id);
    advanceFocusSelectionAfterResolve('decision:' + decision.id);
    showToast('已转派给 @' + clean + ' 并同步 GitHub 工单');
    await refresh(true);
    return true;
  } catch (error) {
    showToast('转派失败：' + (error?.message || String(error)));
    return false;
  } finally {
    inFlightCommands.delete(cmdKey);
    renderOverview(true);
    if (selectedEntity) { decisionViewKey = null; renderDrawer(); }
    if (viewMode === 'focus') renderFocusInbox(true);
  }
}

function cpHasOpenGhAssigneeMenu() {
  for (const draft of cpDecisionCustomDrafts.values()) {
    if (draft?.menuOpen) return true;
  }
  return false;
}

function cpCloseAllGhAssigneeMenus(exceptDecisionId) {
  let closedAny = false;
  for (const [id, draft] of cpDecisionCustomDrafts.entries()) {
    if (exceptDecisionId && id === exceptDecisionId) continue;
    if (draft?.menuOpen) {
      draft.menuOpen = false;
      closedAny = true;
    }
  }
  if (typeof document !== 'undefined' && typeof document.querySelectorAll === 'function') {
    for (const comboEl of document.querySelectorAll('[data-cp-gh-combo]')) {
      if (exceptDecisionId && comboEl?.dataset?.cpGhCombo === exceptDecisionId) continue;
      const menuEl = typeof comboEl.querySelector === 'function' ? comboEl.querySelector('.cp-gh-menu') : null;
      if (menuEl && !menuEl.hidden) {
        menuEl.hidden = true;
        setClass(menuEl, 'is-open-down', false);
        closedAny = true;
      }
      const btnEl = typeof comboEl.querySelector === 'function' ? comboEl.querySelector('.cp-gh-combo-toggle') : null;
      if (btnEl) {
        btnEl.textContent = '▾';
        if (typeof btnEl.setAttribute === 'function') btnEl.setAttribute('aria-expanded', 'false');
      }
    }
  }
  return closedAny;
}

function cpBuildDecisionCustomControls(decision, biz, busy) {
  if (!isLocalWritable) return null;
  const repo = biz?.source?.kind === 'issue' ? (biz.source.repository || '') : '';
  const projectId = decision.projectId || biz?.projectId || '';
  const cacheKey = projectId + '::' + repo;
  const draft = cpDecisionCustomDrafts.get(decision.id) || { customPlan: '', assignee: '', menuOpen: false };
  cpDecisionCustomDrafts.set(decision.id, draft);

  const wrap = node('div', 'cp-custom-decision-bar');
  wrap.dataset.cpCustomDecision = decision.id;

  const row = node('div', 'cp-custom-decision-row');

  // 1. Custom Plan Input
  const planInput = node('input', 'cp-custom-plan-input');
  planInput.type = 'text';
  planInput.value = draft.customPlan;
  planInput.disabled = busy;
  planInput.placeholder = '或直接填写自定义拍板方案（不局限于上方预设方案）…';
  planInput.setAttribute('aria-label', '自定义拍板方案');
  planInput.addEventListener('input', () => {
    draft.customPlan = planInput.value;
  });

  // 2. Editable GitHub Assignee Combobox
  const combo = node('div', 'cp-gh-combo');
  combo.dataset.cpGhCombo = decision.id;
  const comboBox = node('div', 'cp-gh-combo-box');
  const atSpan = node('span', 'mono meta-muted', '@');
  const assigneeInput = node('input', 'cp-gh-combo-input mono');
  assigneeInput.type = 'text';
  assigneeInput.value = draft.assignee;
  assigneeInput.disabled = busy;
  assigneeInput.placeholder = '手动输入或选 GitHub 人员';
  assigneeInput.setAttribute('aria-label', 'GitHub 指派人');

  const toggleBtn = node('button', 'cp-gh-combo-toggle', draft.menuOpen ? '▴' : '▾');
  toggleBtn.type = 'button';
  toggleBtn.disabled = busy;
  toggleBtn.title = '展开仓库 GitHub 人员列表';
  toggleBtn.setAttribute('aria-expanded', String(Boolean(draft.menuOpen)));

  const menu = node('div', 'cp-gh-menu');
  menu.hidden = !draft.menuOpen;
  menu.addEventListener('click', event => stopProp(event));

  const syncMenuPlacement = () => {
    if (!draft.menuOpen) {
      setClass(menu, 'is-open-down', false);
      return;
    }
    let openDown = false;
    if (combo.isConnected && typeof combo.getBoundingClientRect === 'function' && typeof window !== 'undefined') {
      const rect = combo.getBoundingClientRect();
      const vh = window.innerHeight || 0;
      if (rect && vh > 0 && rect.top < 240 && (vh - rect.bottom) > rect.top) {
        openDown = true;
      }
    }
    setClass(menu, 'is-open-down', openDown);
  };

  const renderMenu = () => {
    menu.hidden = !draft.menuOpen;
    toggleBtn.textContent = draft.menuOpen ? '▴' : '▾';
    toggleBtn.setAttribute('aria-expanded', String(Boolean(draft.menuOpen)));
    syncMenuPlacement();
    if (!draft.menuOpen) return;
    const cached = cpGithubAssigneesCache.get(cacheKey);
    const frag = document.createDocumentFragment();
    const head = node('div', 'cp-gh-menu-head');
    head.append(node('span', '', cached?.loading ? '正在拉取 GitHub 人员…' : ('GitHub 人员' + (repo ? ' · ' + repo : ''))));
    const refBtn = node('button', 'cp-wf-drill-link', '↻ 刷新');
    refBtn.type = 'button';
    refBtn.addEventListener('click', event => {
      stopProp(event);
      void cpFetchGitHubAssignees(projectId, repo, true).then(renderMenu);
      renderMenu();
    });
    head.append(refBtn);
    frag.append(head);

    const list = node('div', 'cp-gh-menu-list');
    const q = String(draft.assignee || '').trim().replace(/^@+/, '').toLowerCase();
    const items = (cached?.items || []).filter(item => {
      if (!q) return true;
      return String(item.login || '').toLowerCase().includes(q) || String(item.name || '').toLowerCase().includes(q);
    });

    if (cached?.loading && !items.length) {
      list.append(node('div', 'cp-kpi-sub', '加载仓库协作者中…'));
    } else if (!items.length) {
      const emptyMsg = q
        ? ('无匹配项，可直接按手动输入 @' + q + ' 提交')
        : (cached?.error ? ('拉取人员列表失败（' + cached.error + '），可直接手动输入 GitHub handle') : '暂未获取到人员列表，可直接手动输入 GitHub handle');
      list.append(node('div', 'cp-kpi-sub', emptyMsg));
    } else {
      for (const person of items.slice(0, 30)) {
        const opt = node('button', 'cp-gh-menu-item');
        opt.type = 'button';
        opt.append(
          node('span', 'mono', '@' + person.login),
          node('span', 'cp-kpi-sub', person.name || person.role || ''),
        );
        opt.addEventListener('click', event => {
          stopProp(event);
          draft.assignee = person.login;
          assigneeInput.value = person.login;
          draft.menuOpen = false;
          renderMenu();
        });
        list.append(opt);
      }
    }
    frag.append(list);
    menu.replaceChildren(frag);
  };

  const openMenu = () => {
    if (busy) return;
    cpCloseAllGhAssigneeMenus(decision.id);
    draft.menuOpen = true;
    void cpFetchGitHubAssignees(projectId, repo, false).then(renderMenu);
    renderMenu();
  };

  assigneeInput.addEventListener('focus', openMenu);
  assigneeInput.addEventListener('click', event => {
    stopProp(event);
    openMenu();
  });
  assigneeInput.addEventListener('input', () => {
    draft.assignee = assigneeInput.value.replace(/^@+/, '');
    draft.menuOpen = true;
    renderMenu();
  });
  toggleBtn.addEventListener('click', event => {
    stopProp(event);
    if (busy) return;
    if (draft.menuOpen) {
      draft.menuOpen = false;
      renderMenu();
    } else {
      openMenu();
    }
  });

  comboBox.append(atSpan, assigneeInput, toggleBtn);
  combo.append(comboBox, menu);

  // 3. Submit Custom Plan Button
  const customSubmitBtn = node('button', 'cp-custom-submit-btn', '自定义拍板');
  customSubmitBtn.type = 'button';
  customSubmitBtn.disabled = busy;
  customSubmitBtn.dataset.decisionAction = 'custom_plan';
  customSubmitBtn.addEventListener('click', () => {
    const planText = String(draft.customPlan || '').trim();
    const assignee = String(draft.assignee || '').trim().replace(/^@+/, '');
    if (!planText) {
      showToast('请先填写自定义拍板方案内容');
      cpSafeFocus(planInput);
      return;
    }
    void resolveDecisionCommand(decision, {
      action: 'approve_with_edits',
      customPlan: planText,
      ...(assignee ? { reassignTo: assignee } : {}),
    });
  });

  // 4. Transfer Only Button
  const transferBtn = node('button', 'cp-transfer-only-btn', '仅转派此人');
  transferBtn.type = 'button';
  transferBtn.disabled = busy;
  transferBtn.dataset.decisionAction = 'reassign_only';
  transferBtn.addEventListener('click', () => {
    const assignee = String(draft.assignee || '').trim().replace(/^@+/, '');
    const note = String(draft.customPlan || '').trim();
    void cpReassignDecisionIssueCommand(decision, assignee, note);
  });

  row.append(planInput, combo, customSubmitBtn, transferBtn);
  wrap.append(row);
  if (draft.menuOpen) renderMenu();
  return wrap;
}

/* ==================== Multi-Dimensional Statistics Modal (4 Ranges × 4 Tabs) ==================== */

function cpOpenStatsModal() {
  cpStatsOpen = true;
  cpRenderStatsModal();
}

function cpCloseStatsModal() {
  cpStatsOpen = false;
  const backdrop = $('stats-modal-backdrop');
  if (backdrop) backdrop.hidden = true;
}

function cpRenderStatsModal() {
  const backdrop = $('stats-modal-backdrop');
  if (!backdrop) return;
  backdrop.hidden = !cpStatsOpen;
  if (!cpStatsOpen) return;

  const pill = $('stats-runtime-pill');
  const body = $('stats-modal-body');
  const foot = $('stats-modal-foot-meta');
  if (!body) return;

  if (cpStatsRange !== 'today' && cpStatsRange !== '7d' && cpStatsRange !== '30d') {
    cpStatsRange = '7d';
  }
  const rangeButtons = typeof document !== 'undefined' && document.querySelectorAll ? document.querySelectorAll('[data-stats-range]') : [];
  for (const btn of rangeButtons) {
    setClass(btn, 'active', btn.dataset.statsRange === cpStatsRange);
  }
  const tabButtons = typeof document !== 'undefined' && document.querySelectorAll ? document.querySelectorAll('[data-stats-tab]') : [];
  for (const btn of tabButtons) {
    setClass(btn, 'active', btn.dataset.statsTab === cpStatsTab);
  }

  const bucket = snapshot?.stats?.buckets?.[cpStatsRange] || null;

  if (pill) {
    pill.textContent = snapshot?.runtime?.status === 'running' ? '● 运行正常' : '态势快照';
  }
  if (foot) {
    foot.textContent = snapshot?.stats?.generatedAt
      ? ('统计快照生成于 ' + formatExactTime(snapshot.stats.generatedAt))
      : '实时汇总自控制平面持久化账本';
  }

  if (!bucket) {
    body.replaceChildren(node('div', 'empty-box', '暂无统计数据，等待控制平面同步。'));
    return;
  }

  const rangeLabelMap = { today: '今日', '7d': '近 7 天', '30d': '近 30 天' };
  const rangeTitle = rangeLabelMap[cpStatsRange] || cpStatsRange;
  const frag = document.createDocumentFragment();

  if (cpStatsTab === 'overview') {
    const kpis = node('div', 'cp-kpi-grid');
    const addKpi = (label, val, sub, tone) => {
      const c = node('div', 'cp-kpi-card');
      c.append(
        node('span', 'cp-kpi-label', label),
        node('strong', 'cp-kpi-value tnum' + (tone ? ' ' + tone : ''), val),
        node('span', 'cp-kpi-sub', sub),
      );
      kpis.append(c);
    };
    addKpi('已交付数', String(bucket.deliveredCount), '进行中 ' + bucket.activeCount + ' · 待拍板 ' + bucket.openDecisionCount, 'is-ok');
    addKpi('中位耗时 (P50)', cpFormatDurationShort(bucket.p50DurationMs), 'P90 ' + cpFormatDurationShort(bucket.p90DurationMs), 'is-info');
    addKpi('一次通过率', bucket.firstPassRatePct + '%', '改派恢复 ' + bucket.reassignCount + ' 次', '');
    addKpi('待合批发车', String(bucket.pendingBatchCount), '静默/异常 ' + bucket.stallCount + ' 次', '');
    frag.append(kpis);

    // Trend chart
    const trendPanel = node('div', 'cp-stats-panel');
    const tHead = node('div', 'cp-stats-panel-head');
    tHead.append(node('span', '', '吞吐与交付趋势（' + rangeTitle + '）'), node('span', 'cp-kpi-sub', '绿: 已交付 · 橙: 介入/推进 · 红: 异常/阻塞'));
    trendPanel.append(tHead);
    const barsWrap = node('div', 'cp-trend-bars');
    const maxVal = Math.max(1, ...(bucket.trend || []).map(t => (t.delivered || 0) + (t.intervened || 0) + (t.failed || 0)));
    for (const col of (bucket.trend || [])) {
      const colEl = node('div', 'cp-trend-col');
      const stack = node('div', 'cp-trend-stack');
      if (col.failed > 0) {
        const s = node('div', 'cp-trend-seg is-err');
        s.style.height = Math.max(8, Math.round((col.failed / maxVal) * 72)) + 'px';
        stack.append(s);
      }
      if (col.intervened > 0) {
        const s = node('div', 'cp-trend-seg is-warn');
        s.style.height = Math.max(8, Math.round((col.intervened / maxVal) * 72)) + 'px';
        stack.append(s);
      }
      if (col.delivered > 0) {
        const s = node('div', 'cp-trend-seg is-ok');
        s.style.height = Math.max(8, Math.round((col.delivered / maxVal) * 72)) + 'px';
        stack.append(s);
      }
      colEl.append(stack, node('span', 'cp-kpi-sub mono', col.label));
      barsWrap.append(colEl);
    }
    trendPanel.append(barsWrap);
    frag.append(trendPanel);

    // Lifecycle distribution
    const lc = bucket.lifecycleBreakdown || { deliveredPct: 0, runningPct: 0, queuedPct: 0, attentionPct: 0, failedPct: 0 };
    const distPanel = node('div', 'cp-stats-panel');
    distPanel.append(node('div', 'cp-stats-panel-head', '任务生命周期占比分布'));
    const barTrack = node('div', 'cp-progress-track');
    for (const [pct, cls] of [
      [lc.deliveredPct, 'is-ok'],
      [lc.runningPct, 'is-info'],
      [lc.attentionPct, 'is-warn'],
      [lc.failedPct, 'is-err'],
    ]) {
      if (pct > 0) {
        const seg = node('div', 'cp-progress-seg ' + cls);
        seg.style.width = pct + '%';
        barTrack.append(seg);
      }
    }
    distPanel.append(barTrack);
    for (const [label, pct] of [
      ['已交付', lc.deliveredPct],
      ['执行推进中', lc.runningPct],
      ['待拍板 / 需介入', lc.attentionPct],
      ['排队待启动', lc.queuedPct],
      ['异常终止', lc.failedPct],
    ]) {
      const row = node('div', 'cp-stats-row');
      row.append(node('span', '', label), node('strong', 'mono tnum', pct + '%'));
      distPanel.append(row);
    }
    frag.append(distPanel);
  } else if (cpStatsTab === 'tokens') {
    const modelPanel = node('div', 'cp-stats-panel');
    modelPanel.append(node('div', 'cp-stats-panel-head', '按执行后端与模型分布'));
    const list = bucket.models || [];
    if (!list.length) {
      modelPanel.append(node('div', 'cp-kpi-sub', '当前统计周期内尚无模型执行记录'));
    } else {
      for (const m of list) {
        const row = node('div', 'cp-stats-row');
        row.append(
          node('span', 'mono', m.label || m.key),
          node('span', 'mono tnum', m.runs + ' 次 (' + m.sharePct + '%) · 均耗 ' + cpFormatDurationShort(m.avgDurationMs)),
        );
        const track = node('div', 'cp-progress-track');
        const fill = node('div', 'cp-progress-seg is-info');
        fill.style.width = Math.max(4, m.sharePct) + '%';
        track.append(fill);
        modelPanel.append(row, track);
      }
    }
    frag.append(modelPanel);

    const gov = snapshot?.workerGovernance;
    if (gov) {
      const govPanel = node('div', 'cp-stats-panel');
      govPanel.append(
        node('div', 'cp-stats-panel-head', '上下文配额与防膨胀护栏'),
        node('div', 'cp-stats-row', '单 Worker 记录配额上限：' + gov.workerRecordLimit + ' 条（置顶 ' + gov.workerPinnedRecordLimit + ' 条，单条 ' + gov.recordTextLimit + ' 字）'),
        node('div', 'cp-stats-row', '失败改派自动交接包：' + (gov.autoHandoffBundle ? '已启用（避免重跑白耗 Token）' : '未启用')),
      );
      frag.append(govPanel);
    }
  } else if (cpStatsTab === 'reliability') {
    const attrList = Array.isArray(bucket.stallAttribution) ? bucket.stallAttribution : [];
    const kpis = node('div', 'cp-kpi-grid');
    const addKpi = (l, v, s) => {
      const c = node('div', 'cp-kpi-card');
      c.append(node('span', 'cp-kpi-label', l), node('strong', 'cp-kpi-value tnum', v), node('span', 'cp-kpi-sub', s));
      kpis.append(c);
    };
    addKpi('静默/异常总数', String(bucket.stallCount), 'Watchdog + 执行故障');
    addKpi('改派接替次数', String(bucket.reassignCount), '携带失败交接包续跑');
    addKpi('一次通过率', bucket.firstPassRatePct + '%', '无改派直接交付');
    addKpi('监测节点数', String((bucket.nodes || []).length), '本机 + 远端执行节点');
    frag.append(kpis);

    const nodePanel = node('div', 'cp-stats-panel');
    nodePanel.append(node('div', 'cp-stats-panel-head', '执行节点可靠度排行'));
    const nodes = bucket.nodes || [];
    if (!nodes.length) {
      nodePanel.append(node('div', 'cp-kpi-sub', '当前周期尚无节点执行样本'));
    } else {
      for (const n of nodes) {
        const row = node('div', 'cp-stats-row');
        row.append(
          node('strong', 'mono', n.node),
          node('span', 'mono tnum', '执行 ' + n.runs + ' · 静默 ' + n.stallCount + ' · 均耗 ' + cpFormatDurationShort(n.avgDurationMs) + ' · 可靠率 ' + n.successRatePct + '%'),
        );
        const track = node('div', 'cp-progress-track');
        const fill = node('div', 'cp-progress-seg ' + (n.successRatePct >= 85 ? 'is-ok' : n.successRatePct >= 65 ? 'is-warn' : 'is-err'));
        fill.style.width = Math.max(4, n.successRatePct) + '%';
        track.append(fill);
        nodePanel.append(row, track);
      }
    }
    frag.append(nodePanel);

    const causePanel = node('div', 'cp-stats-panel');
    causePanel.append(node('div', 'cp-stats-panel-head', '静默与卡顿根因归类'));
    if (!attrList.length) {
      causePanel.append(node('div', 'cp-kpi-sub', '当前统计周期内无卡顿归因记录'));
    } else {
      for (const item of attrList) {
        const row = node('div', 'cp-stats-row');
        row.append(node('span', '', item.cause), node('strong', 'mono tnum', item.count + ' 次 (' + item.pct + '%)'));
        causePanel.append(row);
      }
    }
    frag.append(causePanel);
  } else {
    const db = bucket.decisionBreakdown || { recommendedPct: 0, customPct: 0, otherPct: 0, totalResolved: 0 };
    const ch = bucket.channelBreakdown || { localWebPct: 0, feishuPct: 0 };
    const kpis = node('div', 'cp-kpi-grid');
    const addKpi = (l, v, s) => {
      const c = node('div', 'cp-kpi-card');
      c.append(node('span', 'cp-kpi-label', l), node('strong', 'cp-kpi-value tnum', v), node('span', 'cp-kpi-sub', s));
      kpis.append(c);
    };
    addKpi('待拍板决策', String(bucket.openDecisionCount), '当前未决队列');
    addKpi('已完成拍板', String(db.totalResolved), '周期内全通道累计');
    addKpi('平均响应耗时', cpFormatDurationShort(bucket.avgDecisionResponseMs), '创建至人工确认');
    addKpi('自定义方案占比', db.customPct + '%', '采纳推荐 ' + db.recommendedPct + '%');
    frag.append(kpis);

    const chPanel = node('div', 'cp-stats-panel');
    chPanel.append(node('div', 'cp-stats-panel-head', '决策渠道与处置方式占比'));
    const rows = [
      ['本地 Web 控制台拍板', ch.localWebPct + '%'],
      ['飞书交互卡片拍板', ch.feishuPct + '%'],
      ['按推荐方案快速通过', db.recommendedPct + '%'],
      ['自定义方案 / 带意见修正', db.customPct + '%'],
      ['打回重做或其他', db.otherPct + '%'],
    ];
    for (const [label, val] of rows) {
      const row = node('div', 'cp-stats-row');
      row.append(node('span', '', label), node('strong', 'mono tnum', val));
      chPanel.append(row);
    }
    frag.append(chPanel);
  }

  body.replaceChildren(frag);
}

/* ==================== Live 1s Zero-Flicker Clock Ticker & Global Event Wiring ==================== */

function cpTickLiveClocks() {
  if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return;
  if (document.hidden) return;
  const now = cpNowMs();
  // Only live-tick active silent stall badges so idle polling preserves static DOM identity
  const silentNodes = document.querySelectorAll('[data-cp-live-silent-since]');
  for (const el of silentNodes) {
    const since = Number(el.dataset.cpLiveSilentSince || 0);
    if (since > 0) el.textContent = '静默 ' + cpFormatDurationShort(Math.max(1000, now - since));
  }
}

function cpBindControlPlaneEvents() {
  $('mode-coord-btn')?.addEventListener('click', () => openFirstCoordinator());

  $('delivery-quick-btn')?.addEventListener('click', () => {
    if (viewMode !== 'panorama') setViewMode('panorama');
    railUserOpen = true;
    deliveryQueueCollapsed = false;
    reconcileWorkbenchShell();
    renderOverview(true);
    const strip = $('delivery-queue-strip');
    if (strip && typeof strip.scrollIntoView === 'function') {
      strip.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  });

  $('stats-trigger-btn')?.addEventListener('click', cpOpenStatsModal);
  $('stats-modal-close')?.addEventListener('click', cpCloseStatsModal);
  $('stats-modal-done')?.addEventListener('click', cpCloseStatsModal);
  $('stats-modal-backdrop')?.addEventListener('click', event => {
    if (event?.target === $('stats-modal-backdrop')) cpCloseStatsModal();
  });

  if (typeof document !== 'undefined' && typeof document.querySelectorAll === 'function') {
    for (const btn of document.querySelectorAll('[data-stats-range]')) {
      btn.addEventListener('click', () => {
        cpStatsRange = btn.dataset.statsRange || '7d';
        cpRenderStatsModal();
      });
    }
    for (const btn of document.querySelectorAll('[data-stats-tab]')) {
      btn.addEventListener('click', () => {
        cpStatsTab = btn.dataset.statsTab || 'overview';
        cpRenderStatsModal();
      });
    }
  }

  $('master-plan-btn')?.addEventListener('click', event => {
    stopProp(event);
    cpMasterPlanOpen = !cpMasterPlanOpen;
    cpSyncDrawerHeaderControls(resolveDrawerTarget());
  });

  $('bottleneck-jump-btn')?.addEventListener('click', () => {
    const wId = $('bottleneck-jump-btn')?.dataset?.cpBottleneckWorker || '';
    if (!wId) return;
    cpSelectWaterfallWorker(wId, { openInspector: true, tab: 'steps', focusInput: isLocalWritable, mode: 'steer' });
  });

  $('rinsp-tab-steps')?.addEventListener('click', () => setRightInspector('steps', true));

  $('composer-btw-toggle')?.addEventListener('click', () => {
    cpSetComposerMode(cpComposerMode === 'btw' ? 'steer' : 'btw');
    $('composer-input')?.focus?.();
  });

  $('reassign-modal-close')?.addEventListener('click', cpCloseReassignModal);
  $('reassign-modal-cancel')?.addEventListener('click', cpCloseReassignModal);
  $('reassign-modal-confirm')?.addEventListener('click', () => void cpSubmitReassignWorker());
  $('reassign-modal-backdrop')?.addEventListener('click', event => {
    if (event?.target === $('reassign-modal-backdrop')) cpCloseReassignModal();
  });

  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('click', event => {
      const target = event?.target || null;
      const menu = $('cp-row-action-menu');
      if (menu && !menu.hidden && typeof menu.contains === 'function' && target && !menu.contains(target)) {
        cpCloseRowActionMenu();
      }
      const mpWrap = $('master-plan-wrap');
      if (cpMasterPlanOpen && mpWrap && typeof mpWrap.contains === 'function' && target && !mpWrap.contains(target)) {
        cpMasterPlanOpen = false;
        const pop = $('master-plan-popover');
        if (pop) pop.hidden = true;
      }
      if (cpHasOpenGhAssigneeMenu()) {
        let insideCombo = false;
        if (target && typeof target.closest === 'function' && target.closest('[data-cp-gh-combo]')) {
          insideCombo = true;
        } else if (target && typeof document.querySelectorAll === 'function') {
          for (const comboEl of document.querySelectorAll('[data-cp-gh-combo]')) {
            if (typeof comboEl.contains === 'function' && comboEl.contains(target)) {
              insideCombo = true;
              break;
            }
          }
        }
        if (!insideCombo) cpCloseAllGhAssigneeMenus(null);
      }
    });

    document.addEventListener('keydown', event => {
      const tag = event?.target?.tagName || '';
      const editing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || Boolean(event?.target?.isContentEditable);
      if (event?.key === 'Escape') {
        if (cpStatsOpen) { cpCloseStatsModal(); return; }
        if (cpReassignOpen) { cpCloseReassignModal(); return; }
        if (cpRowMenuWorkerId) { cpCloseRowActionMenu(); return; }
        if (cpHasOpenGhAssigneeMenu()) { cpCloseAllGhAssigneeMenus(null); return; }
        if (cpMasterPlanOpen) {
          cpMasterPlanOpen = false;
          const pop = $('master-plan-popover');
          if (pop) pop.hidden = true;
          return;
        }
      }
      if (!editing && event?.key === ']' && selectedEntity) {
        if (typeof event.preventDefault === 'function') event.preventDefault();
        setRightInspector(rightInspectorTab, !rightInspectorOpen);
      }
    });
  }

  if (typeof window !== 'undefined' && typeof window.setInterval === 'function' && !cpLiveTickHandle) {
    cpLiveTickHandle = window.setInterval(cpTickLiveClocks, 1000);
  }
}

cpBindControlPlaneEvents();
`;
