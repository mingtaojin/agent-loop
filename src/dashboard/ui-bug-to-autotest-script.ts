export const dashboardBugToAutotestScript = String.raw`
/* ==================== Track D: Closed Bug -> AutoTest Three-Stage Workbench ==================== */

let btaModalOpen = false;
let btaLoading = false;
let btaScanning = false;
let btaDispatching = false;
let btaData = null;
let btaSelectedProjectId = '';

// Three-stage lifecycle state: 'pending' | 'inprogress' | 'processed'
let btaStage = 'pending';
let btaPendingQueue = 'all';   // all | wakeups | deep | light
let btaPendingModule = 'all';
let btaInProgSub = 'all';      // all | waiting_approval | running | queued
let btaProcessedSub = 'all';   // all | implemented | stale_refresh | spec_committed | covered_e2e | covered_unit | vdev_blocked | manual_only
let btaSearchQuery = '';
let btaRenderLimit = 200;

// Scan & dispatch controls
let btaScanMode = 'recent';    // recent | all | issues
let btaScanIssuesText = '';
let btaStageGoal = 'spec_pr';
let btaWaveSize = '8';
let btaParallelWaves = '3';
let btaSyncStaleLedger = false;
let btaSyncLabels = true;
let btaPreferredNode = 'auto';
let btaOperatorNote = '';
let btaAdvOpen = false;
const btaSelectedIssues = new Set();

function btaCurrentProject() {
  if (!btaData || !Array.isArray(btaData.projects)) return null;
  return btaData.projects.find(p => p.projectId === btaSelectedProjectId)
    || btaData.projects.find(p => p.supported)
    || btaData.projects[0]
    || null;
}

function btaIsWritable() {
  return Boolean(isLocalWritable && btaData?.editable !== false);
}

function btaSyncTopbarPill() {
  const btn = $('bta-trigger-btn');
  const badge = $('bta-trigger-badge');
  if (!btn) return;
  const configured = Boolean(snapshot?.bugToAutotestConfigured || btaData?.configured);
  btn.hidden = !configured;
  if (!configured) return;
  const s = snapshot?.bugToAutotestSummary || null;
  const wakeupCount = Number(s?.wakeupCount || 0);
  const inProgCount = Number(s?.inProgressCount || 0);
  const pendingTotal = Number(s?.pendingTotal || 0);
  const staleCount = Number(s?.staleImplementedCount || 0);
  if (badge) {
    if (s?.scanning || btaScanning) {
      badge.hidden = false;
      badge.textContent = '扫描中';
      setClass(badge, 'warn', true);
    } else if (wakeupCount > 0) {
      badge.hidden = false;
      badge.textContent = '唤醒 ' + wakeupCount;
      setClass(badge, 'warn', true);
    } else if (inProgCount > 0) {
      badge.hidden = false;
      badge.textContent = '在途 ' + inProgCount;
      setClass(badge, 'warn', false);
    } else if (pendingTotal > 0) {
      badge.hidden = false;
      badge.textContent = String(pendingTotal);
      setClass(badge, 'warn', false);
    } else if (staleCount > 0) {
      badge.hidden = false;
      badge.textContent = '刷新 ' + staleCount;
      setClass(badge, 'warn', false);
    } else {
      badge.hidden = true;
      badge.textContent = '';
    }
  }
}

function btaSetBanner(kind, message) {
  const banner = $('bta-modal-banner');
  if (!banner) return;
  if (!message) {
    banner.hidden = true;
    banner.textContent = '';
    banner.className = 'intake-banner';
    return;
  }
  banner.hidden = false;
  banner.className = 'intake-banner ' + (kind === 'err' ? 'err' : kind === 'warn' ? 'warn' : 'ok');
  banner.textContent = message;
}

function btaFormatClockShort(ts) {
  if (!ts) return '';
  try {
    const d = new Date(ts);
    return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  } catch {
    return '';
  }
}

function btaFormatDateShort(iso) {
  if (!iso) return '—';
  return String(iso).slice(0, 10);
}

function btaAllPending(proj) {
  if (!proj) return [];
  return [...(proj.wakeups || []), ...(proj.deepAudit || []), ...(proj.lightCheck || [])];
}

function btaCandidateIndex(proj) {
  const map = new Map();
  if (!proj) return map;
  for (const item of btaAllPending(proj)) {
    map.set(item.issueNumber, item);
  }
  return map;
}

function btaFilteredPending(proj) {
  if (!proj) return [];
  let list;
  if (btaPendingQueue === 'wakeups') list = proj.wakeups || [];
  else if (btaPendingQueue === 'deep') list = proj.deepAudit || [];
  else if (btaPendingQueue === 'light') list = proj.lightCheck || [];
  else list = btaAllPending(proj);

  if (btaPendingModule && btaPendingModule !== 'all') {
    list = list.filter(item => item.inferredModule === btaPendingModule);
  }
  const q = String(btaSearchQuery || '').trim().toLowerCase();
  if (!q) return list;
  return list.filter(item => {
    const numStr = '#' + item.issueNumber + ' ' + item.issueNumber;
    const title = String(item.title || '').toLowerCase();
    const mod = String(item.inferredModule || '').toLowerCase();
    const cases = (item.mentionedCaseIds || []).join(' ').toLowerCase();
    const labels = (item.labels || []).join(' ').toLowerCase();
    return numStr.includes(q) || title.includes(q) || mod.includes(q) || cases.includes(q) || labels.includes(q);
  });
}

function btaFilteredInProgress(proj) {
  if (!proj) return [];
  let list = proj.inProgress || [];
  if (btaInProgSub !== 'all') {
    list = list.filter(item => item.stage === btaInProgSub);
  }
  const q = String(btaSearchQuery || '').trim().toLowerCase();
  if (!q) return list;
  return list.filter(item =>
    ('#' + item.issueNumber + ' ' + item.issueNumber).includes(q)
    || String(item.title || '').toLowerCase().includes(q)
    || String(item.waveTitle || '').toLowerCase().includes(q)
    || String(item.node || '').toLowerCase().includes(q),
  );
}

function btaFilteredProcessed(proj) {
  if (!proj) return [];
  let list = proj.processed || [];
  if (btaProcessedSub === 'manual_or_info') {
    list = list.filter(item => item.outcome === 'manual_only' || item.outcome === 'needs_info');
  } else if (btaProcessedSub !== 'all') {
    list = list.filter(item => item.outcome === btaProcessedSub);
  }
  const q = String(btaSearchQuery || '').trim().toLowerCase();
  if (!q) return list;
  return list.filter(item =>
    ('#' + item.issueNumber + ' ' + item.issueNumber).includes(q)
    || String(item.title || '').toLowerCase().includes(q)
    || String(item.rationale || '').toLowerCase().includes(q)
    || String(item.module || '').toLowerCase().includes(q)
    || (item.cases || []).join(' ').toLowerCase().includes(q),
  );
}

function btaAvailableNodes() {
  const seen = new Set();
  const nodes = [];
  for (const profile of snapshot?.workerProfiles || []) {
    const n = String(profile?.node || 'local').trim() || 'local';
    if (!seen.has(n)) {
      seen.add(n);
      nodes.push(n);
    }
  }
  if (!seen.has('local')) nodes.push('local');
  return nodes;
}

function btaEstimateWaves(issueNums, proj) {
  const ws = Math.max(3, parseInt(String(btaWaveSize || '8'), 10) || 8);
  if (!issueNums.length) return 0;
  const idx = btaCandidateIndex(proj);
  let wakeups = 0;
  const byMod = new Map();
  for (const num of issueNums) {
    const info = idx.get(num);
    if (info?.action === 'REAUDIT_VDEV_RESOLVED') wakeups += 1;
    else {
      const m = info?.inferredModule || '常规模块';
      byMod.set(m, (byMod.get(m) || 0) + 1);
    }
  }
  let totalWaves = wakeups > 0 ? Math.ceil(wakeups / ws) : 0;
  for (const cnt of byMod.values()) {
    totalWaves += Math.ceil(cnt / ws);
  }
  return Math.max(1, totalWaves);
}

async function btaLoadSnapshot(projectId) {
  if (btaLoading) return;
  btaLoading = true;
  btaRenderModal();
  try {
    const query = projectId ? ('?projectId=' + encodeURIComponent(projectId)) : '';
    const response = await fetch('/api/v1/bug-to-autotest' + query);
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(payload?.error || ('加载转用例工作台失败 · HTTP ' + response.status));
    }
    btaData = payload;
    if (!btaSelectedProjectId || !payload.projects?.some(p => p.projectId === btaSelectedProjectId)) {
      btaSelectedProjectId = payload.selectedProjectId || payload.projects?.[0]?.projectId || '';
    }
    const proj = btaCurrentProject();
    if (proj) {
      if (proj.lastScanMode === 'all' || proj.lastScanMode === 'recent' || proj.lastScanMode === 'issues') {
        btaScanMode = proj.lastScanMode;
      }
      // Drop any selected issues that moved to inProgress or processed
      const validPending = new Set(btaAllPending(proj).map(item => item.issueNumber));
      for (const n of [...btaSelectedIssues]) {
        if (!validPending.has(n)) btaSelectedIssues.delete(n);
      }
      if (proj.lastScanError) {
        btaSetBanner('warn', '上次扫描异常：' + proj.lastScanError);
      } else {
        btaSetBanner(null, '');
      }
    }
    btaSyncTopbarPill();
  } catch (error) {
    btaSetBanner('err', error?.message || String(error));
  } finally {
    btaLoading = false;
    btaRenderModal();
  }
}

async function btaRunScan(overrideMode) {
  if (!btaIsWritable() || btaScanning) return;
  const proj = btaCurrentProject();
  if (!proj || !proj.supported) return;
  const mode = overrideMode || btaScanMode;
  btaScanMode = mode;

  const body = {
    projectId: proj.projectId,
    mode,
    skipTimelineCheck: true,
    fetchOrigin: true,
  };
  if (mode === 'recent') {
    body.days = 30;
  } else if (mode === 'issues') {
    const nums = String(btaScanIssuesText || '')
      .split(/[\s,，、;；]+/)
      .map(tok => parseInt(tok.replace(/^#/, ''), 10))
      .filter(n => Number.isFinite(n) && n > 0);
    if (nums.length === 0) {
      btaSetBanner('err', '请输入至少一个合法的 GitHub Issue 编号（如 86, 142, 544）');
      return;
    }
    body.issues = [...new Set(nums)];
  }

  btaScanning = true;
  btaSetBanner('ok', mode === 'all'
    ? '正在同步 origin/main 并执行全量无截断增量扫描（约需 15–45 秒，0 Token 消耗）…'
    : '正在同步 origin/main 并执行 0-Token 增量扫描…');
  btaSyncTopbarPill();
  btaRenderModal();
  try {
    const response = await commandFetch('/api/v1/bug-to-autotest/scan', {
      method: 'POST',
      body: JSON.stringify(body),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(payload?.error || ('扫描失败 · HTTP ' + response.status));
    }
    btaData = payload;
    const updated = btaCurrentProject();
    if (updated) {
      const w = updated.wakeups?.length || 0;
      const d = updated.deepAudit?.length || 0;
      const l = updated.lightCheck?.length || 0;
      const s = updated.staleImplemented?.length || 0;
      btaSetBanner('ok', '扫描完成（基线 origin/main）：待处理 ' + (w + d + l) + ' 条（唤醒 ' + w + ' · 深度 ' + d + ' · 轻量 ' + l + '）· 待刷新旧台账 ' + s + ' 项。');
      showToast('扫描完成：待处理 ' + (w + d + l) + ' 条（唤醒 ' + w + '）');
    }
  } catch (error) {
    btaSetBanner('err', error?.message || String(error));
  } finally {
    btaScanning = false;
    btaSyncTopbarPill();
    btaRenderModal();
  }
}

async function btaSubmitDispatch(staleOnly) {
  if (!btaIsWritable() || btaDispatching) return;
  const proj = btaCurrentProject();
  if (!proj || !proj.supported) return;

  const issueNumbers = staleOnly ? [] : [...btaSelectedIssues].sort((a, b) => b - a);
  const staleCaseIds = (staleOnly || btaSyncStaleLedger)
    ? (proj.staleImplemented || []).map(item => item.caseId)
    : [];
  if (issueNumbers.length === 0 && staleCaseIds.length === 0) {
    btaSetBanner('err', '请先在左侧勾选待处理缺陷，或点击上方「一键发起台账刷新」');
    return;
  }

  const index = btaCandidateIndex(proj);
  const issueSummaries = issueNumbers.map(num => {
    const info = index.get(num);
    return {
      issueNumber: num,
      title: String(info?.title || ('#' + num)).slice(0, 140),
      ...(info?.triageLane ? { lane: info.triageLane } : {}),
      ...(info?.action ? { action: info.action } : {}),
      ...(info?.inferredModule ? { module: info.inferredModule } : {}),
      ...(info?.vdevGapIssue ? { vdevGapIssue: info.vdevGapIssue } : {}),
    };
  });

  btaDispatching = true;
  btaSetBanner(null, '');
  btaRenderModal();
  try {
    const response = await commandFetch('/api/v1/projects/' + encodeURIComponent(proj.projectId) + '/bug-to-autotest/dispatch', {
      method: 'POST',
      body: JSON.stringify({
        issueNumbers,
        issueSummaries,
        stageGoal: btaStageGoal,
        waveSize: Math.max(3, Math.min(30, parseInt(String(btaWaveSize || '8'), 10) || 8)),
        maxParallelWaves: Math.max(1, Math.min(8, parseInt(String(btaParallelWaves || '3'), 10) || 3)),
        syncStaleLedger: staleCaseIds.length > 0,
        ...(staleCaseIds.length > 0 ? { staleCaseIds } : {}),
        syncLabels: btaSyncLabels,
        preferredNode: btaPreferredNode,
        ...(String(btaOperatorNote || '').trim() ? { note: String(btaOperatorNote).trim() } : {}),
      }),
    });
    const receipt = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(receipt?.error || ('发起转用例批次失败 · HTTP ' + response.status));
    }
    if (!staleOnly) {
      btaSelectedIssues.clear();
      btaOperatorNote = '';
    }
    showToast(receipt.summary || '已向协调者发起轨道 D 并行转用例计划');
    btaCloseModal();
    if (receipt.coordinatorTaskId && typeof selectEntity === 'function') {
      if (viewMode !== 'panorama') setViewMode('panorama');
      selectEntity('actor', receipt.coordinatorTaskId);
    } else if (typeof openFirstCoordinator === 'function') {
      openFirstCoordinator();
    }
  } catch (error) {
    btaSetBanner('err', error?.message || String(error));
  } finally {
    btaDispatching = false;
    btaRenderModal();
  }
}

function btaOpenModal() {
  const backdrop = $('bta-modal-backdrop');
  if (!backdrop) return;
  btaModalOpen = true;
  btaRenderLimit = 200;
  backdrop.hidden = false;
  btaRenderModal();
  void btaLoadSnapshot(btaSelectedProjectId || projectFilter || '');
}

function btaCloseModal() {
  const backdrop = $('bta-modal-backdrop');
  btaModalOpen = false;
  if (backdrop) backdrop.hidden = true;
}

function btaMkTreeItem(label, count, active, opts) {
  const btn = node('button', 'bta-tree-item' + (active ? ' active' : ''));
  btn.type = 'button';
  const left = node('span', 'bta-tree-item-left');
  if (opts?.dot) left.append(node('span', 'bta-dot ' + opts.dot));
  left.append(node('span', 'bta-tree-item-label', label));
  const cnt = node('span', 'bta-tree-count mono tnum' + (opts?.alert ? ' alert' : ''), String(count));
  btn.append(left, cnt);
  return btn;
}

function btaRenderLeftTree(proj) {
  const container = $('bta-left-tree');
  if (!container) return;
  const frag = document.createDocumentFragment();

  if (!proj || !proj.supported) {
    frag.append(node('div', 'delivery-field-hint', proj?.unsupportedReason || '未检测到自动化测试仓'));
    container.replaceChildren(frag);
    return;
  }

  if (btaStage === 'pending') {
    const g1 = node('div', 'bta-tree-group');
    g1.append(node('div', 'bta-tree-title', '待处理队列'));
    const l1 = node('div', 'bta-tree-list');
    const totalPending = (proj.wakeups?.length || 0) + (proj.deepAudit?.length || 0) + (proj.lightCheck?.length || 0);
    const queues = [
      { key: 'all', label: '全部待处理', count: totalPending },
      { key: 'wakeups', label: '唤醒回流（优先）', count: proj.wakeups?.length || 0, dot: 'warn', alert: (proj.wakeups?.length || 0) > 0 },
      { key: 'deep', label: '深度审计候选', count: proj.deepAudit?.length || 0, dot: 'info' },
      { key: 'light', label: '轻量核对队列', count: proj.lightCheck?.length || 0, dot: 'muted' },
    ];
    for (const q of queues) {
      const b = btaMkTreeItem(q.label, q.count, btaPendingQueue === q.key, q);
      b.addEventListener('click', () => {
        btaPendingQueue = q.key;
        if (q.key === 'wakeups') btaPendingModule = 'all';
        btaRenderLimit = 200;
        btaRenderModal();
      });
      l1.append(b);
    }
    g1.append(l1);
    frag.append(g1);

    const g2 = node('div', 'bta-tree-group bta-tree-divider');
    g2.append(node('div', 'bta-tree-title', '按业务模块筛选'));
    const l2 = node('div', 'bta-tree-list');
    const allModBtn = btaMkTreeItem('全部模块', totalPending, btaPendingModule === 'all');
    allModBtn.addEventListener('click', () => { btaPendingModule = 'all'; btaRenderLimit = 200; btaRenderModal(); });
    l2.append(allModBtn);
    for (const mb of proj.moduleBuckets || []) {
      const b = btaMkTreeItem(mb.module, mb.count, btaPendingModule === mb.module);
      b.addEventListener('click', () => {
        btaPendingModule = mb.module;
        if (btaPendingQueue === 'wakeups') btaPendingQueue = 'all';
        btaRenderLimit = 200;
        btaRenderModal();
      });
      l2.append(b);
    }
    g2.append(l2);
    frag.append(g2);
  } else if (btaStage === 'inprogress') {
    const g = node('div', 'bta-tree-group');
    g.append(node('div', 'bta-tree-title', '在途波次状态'));
    const l = node('div', 'bta-tree-list');
    const list = proj.inProgress || [];
    const waitCnt = list.filter(x => x.stage === 'waiting_approval').length;
    const runCnt = list.filter(x => x.stage === 'running').length;
    const qCnt = list.filter(x => x.stage === 'queued').length;
    for (const it of [
      { key: 'all', label: '全部在途缺陷', count: list.length },
      { key: 'waiting_approval', label: '待预览拍板（收件箱）', count: waitCnt, dot: 'warn', alert: waitCnt > 0 },
      { key: 'running', label: 'Worker 审计 / 落盘中', count: runCnt, dot: 'info' },
      { key: 'queued', label: '已入协调者队列', count: qCnt, dot: 'muted' },
    ]) {
      const b = btaMkTreeItem(it.label, it.count, btaInProgSub === it.key, it);
      b.addEventListener('click', () => { btaInProgSub = it.key; btaRenderModal(); });
      l.append(b);
    }
    g.append(l);
    frag.append(g);
  } else {
    const g = node('div', 'bta-tree-group');
    g.append(node('div', 'bta-tree-title', '历史已处理终态（台账全量）'));
    const l = node('div', 'bta-tree-list');
    const bo = proj.ledger?.byOutcome || {};
    const total = proj.processed?.length || 0;
    const manualAndInfo = Number(bo.manual_only || 0) + Number(bo.needs_info || 0);
    for (const it of [
      { key: 'all', label: '全部已处理台账', count: total },
      { key: 'implemented', label: '已产例 · 已固化', count: Number(bo.implemented || 0), dot: 'ok' },
      { key: 'stale_refresh', label: '已固化 · 待刷新台账', count: Number(bo.stale_refresh || 0), dot: 'info', alert: Number(bo.stale_refresh || 0) > 0 },
      { key: 'spec_committed', label: '原文已落盘待固化', count: Number(bo.spec_committed || 0), dot: 'info' },
      { key: 'covered_e2e', label: '已有 E2E 覆盖', count: Number(bo.covered_e2e || 0), dot: 'ok' },
      { key: 'covered_unit', label: '单测已充分兜底', count: Number(bo.covered_unit || 0), dot: 'muted' },
      { key: 'vdev_blocked', label: '虚拟设备缺口等待中', count: Number(bo.vdev_blocked || 0), dot: 'warn' },
      { key: 'manual_or_info', label: '仅真机人工 / 待补信息', count: manualAndInfo, dot: 'muted' },
    ]) {
      const b = btaMkTreeItem(it.label, it.count, btaProcessedSub === it.key, it);
      b.addEventListener('click', () => { btaProcessedSub = it.key; btaRenderLimit = 200; btaRenderModal(); });
      l.append(b);
    }
    g.append(l);
    frag.append(g);
  }

  container.replaceChildren(frag);
}

function btaRenderTable(proj) {
  const head = $('bta-tbl-head');
  const body = $('bta-tbl-body');
  const countLabel = $('bta-view-count');
  const quickBtns = $('bta-quick-btns');
  if (!head || !body) return;

  const writable = btaIsWritable();
  if (quickBtns) quickBtns.hidden = btaStage !== 'pending';

  const headFrag = document.createDocumentFragment();
  const bodyFrag = document.createDocumentFragment();

  if (!proj || !proj.supported) {
    head.replaceChildren();
    bodyFrag.append(node('div', 'empty-box', proj?.unsupportedReason || '当前项目未检测到 OpenTest-AutoTest 仓库'));
    body.replaceChildren(bodyFrag);
    return;
  }

  if (btaStage === 'pending') {
    const items = btaFilteredPending(proj);
    const allChecked = items.length > 0 && items.every(it => btaSelectedIssues.has(it.issueNumber));
    const someChecked = !allChecked && items.some(it => btaSelectedIssues.has(it.issueNumber));

    if (countLabel) countLabel.textContent = '当前视图 ' + items.length + ' 条待处理';
    const selAllBtn = $('bta-select-all-btn');
    const pick8Btn = $('bta-pick-top8-btn');
    const clearBtn = $('bta-clear-sel-btn');
    if (selAllBtn) {
      selAllBtn.disabled = !writable || btaDispatching || items.length === 0;
      selAllBtn.textContent = allChecked ? ('取消全选 (' + items.length + ')') : ('一键全选全部 (' + items.length + ')');
    }
    if (pick8Btn) pick8Btn.disabled = !writable || btaDispatching || items.length === 0;
    if (clearBtn) clearBtn.disabled = btaSelectedIssues.size === 0 || btaDispatching;

    head.className = 'bta-tbl-head cols-pending';
    const headCb = document.createElement('input');
    headCb.type = 'checkbox';
    headCb.className = 'bta-cb';
    headCb.checked = allChecked;
    headCb.indeterminate = someChecked;
    headCb.disabled = !writable || btaDispatching || items.length === 0;
    headCb.title = allChecked ? '取消全选当前视图' : ('全选当前视图全部 ' + items.length + ' 条（无上限）');
    headCb.addEventListener('change', () => {
      if (headCb.checked) {
        for (const it of items) btaSelectedIssues.add(it.issueNumber);
      } else {
        for (const it of items) btaSelectedIssues.delete(it.issueNumber);
      }
      btaRenderModal();
    });
    headFrag.append(
      headCb,
      node('span', '', '单号'),
      node('span', '', '缺陷标题与补测线索'),
      node('span', '', '待办优先级'),
      node('span', '', '归属模块'),
      node('span', 'bta-col-right', '关单日期'),
    );
    head.replaceChildren(headFrag);

    if (!proj.lastScannedAt && items.length === 0) {
      bodyFrag.append(node('div', 'empty-box', '尚未执行过已关闭缺陷扫描。点击右上角「↻ 刷新扫描」即可 0-Token 拉取候选队列。'));
    } else if (items.length === 0) {
      bodyFrag.append(node('div', 'empty-box', btaSearchQuery ? '未找到匹配的待处理缺陷，请调整搜索词或切换左侧模块。' : '当前队列暂无待处理缺陷。'));
    } else {
      for (const item of items.slice(0, btaRenderLimit)) {
        const checked = btaSelectedIssues.has(item.issueNumber);
        const row = node('label', 'bta-tbl-row cols-pending clickable' + (checked ? ' is-selected' : ''));
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.className = 'bta-cb';
        cb.checked = checked;
        cb.disabled = !writable || btaDispatching;
        cb.addEventListener('change', () => {
          if (cb.checked) btaSelectedIssues.add(item.issueNumber);
          else btaSelectedIssues.delete(item.issueNumber);
          btaRenderModal();
        });

        const link = node('a', 'bta-issue-link mono tnum', '#' + item.issueNumber);
        link.href = item.url;
        link.target = '_blank';
        link.rel = 'noreferrer';
        link.addEventListener('click', e => e.stopPropagation());

        const titleCell = node('div', 'bta-title-cell');
        const tEl = node('div', 'bta-row-title', item.title);
        tEl.title = item.title;
        titleCell.append(tEl);
        if (item.vdevGapSummary) {
          titleCell.append(node('div', 'bta-row-sub warn', '已补虚拟设备能力：' + item.vdevGapSummary));
        } else if (item.mentionedCaseIds?.length) {
          titleCell.append(node('div', 'bta-row-sub mono', '提及现行用例：' + item.mentionedCaseIds.slice(0, 4).join(', ')));
        }

        const pillWrap = node('div', '');
        if (item.action === 'REAUDIT_VDEV_RESOLVED') {
          pillWrap.append(node('span', 'bta-pill warn', item.vdevGapIssue ? ('唤醒 #' + item.vdevGapIssue) : '虚拟设备唤醒'));
        } else if (item.action === 'REAUDIT_UPDATED') {
          pillWrap.append(node('span', 'bta-pill info', '有更新待重审'));
        } else if (item.triageLane === 'DEEP_AUDIT') {
          pillWrap.append(node('span', 'bta-pill info', '深度审计'));
        } else {
          pillWrap.append(node('span', 'bta-pill neutral', '轻量核对'));
        }

        row.append(
          cb,
          link,
          titleCell,
          pillWrap,
          node('div', 'bta-col-mod', item.inferredModule),
          node('div', 'bta-col-date mono tnum', btaFormatDateShort(item.closedAt)),
        );
        bodyFrag.append(row);
      }
      if (items.length > btaRenderLimit) {
        const moreWrap = node('div', 'bta-load-more-row');
        const moreBtn = node('button', 'tool-btn', '显示更多（已显示 ' + btaRenderLimit + ' / ' + items.length + ' 条；点顶部「一键全选全部」会直接选中全部 ' + items.length + ' 条）');
        moreBtn.type = 'button';
        moreBtn.addEventListener('click', () => { btaRenderLimit += 300; btaRenderTable(proj); });
        moreWrap.append(moreBtn);
        bodyFrag.append(moreWrap);
      }
    }
  } else if (btaStage === 'inprogress') {
    const items = btaFilteredInProgress(proj);
    if (countLabel) countLabel.textContent = '共 ' + items.length + ' 条处理中（自动锁定防重复选单）';
    head.className = 'bta-tbl-head cols-inprog';
    headFrag.append(
      node('span', '', '单号'),
      node('span', '', '缺陷标题与所属波次'),
      node('span', '', '当前阶段'),
      node('span', '', '执行节点'),
      node('span', 'bta-col-right', '快捷操作'),
    );
    head.replaceChildren(headFrag);

    if (items.length === 0) {
      bodyFrag.append(node('div', 'empty-box', '当前没有正在执行的轨道 D 波次。在「待处理」勾选缺陷后即可并行发车。'));
    } else {
      for (const item of items) {
        const row = node('div', 'bta-tbl-row cols-inprog');
        const link = node('a', 'bta-issue-link mono tnum', '#' + item.issueNumber);
        link.href = item.url;
        link.target = '_blank';
        link.rel = 'noreferrer';

        const titleCell = node('div', 'bta-title-cell');
        titleCell.append(
          node('div', 'bta-row-title', item.title),
          node('div', 'bta-row-sub mono', item.waveTitle + (item.updatedAt ? (' · ' + btaFormatClockShort(item.updatedAt)) : '')),
        );

        const pillTone = item.stage === 'waiting_approval' ? 'warn' : item.stage === 'running' ? 'info' : 'neutral';
        const pillWrap = node('div', '');
        pillWrap.append(node('span', 'bta-pill ' + pillTone, item.stageLabel));

        const actWrap = node('div', 'bta-col-right');
        const actBtn = node('button', item.stage === 'waiting_approval' ? 'intake-save-btn bta-mini-btn' : 'tool-btn bta-mini-btn',
          item.stage === 'waiting_approval' ? '去拍板 ↗' : '看进度');
        actBtn.type = 'button';
        actBtn.addEventListener('click', () => {
          btaCloseModal();
          if (item.stage === 'waiting_approval' && typeof setViewMode === 'function') {
            setViewMode('focus');
          } else if (item.businessTaskId && typeof selectEntity === 'function') {
            if (viewMode !== 'panorama') setViewMode('panorama');
            selectEntity('business', item.businessTaskId);
          } else if (item.workerTaskId && typeof selectEntity === 'function') {
            if (viewMode !== 'panorama') setViewMode('panorama');
            selectEntity('actor', item.workerTaskId);
          }
        });
        actWrap.append(actBtn);

        row.append(link, titleCell, pillWrap, node('div', 'bta-col-mod mono', item.node || 'local'), actWrap);
        bodyFrag.append(row);
      }
    }
  } else {
    const items = btaFilteredProcessed(proj);
    if (countLabel) {
      const srcTag = proj.ledger?.ledgerSource === 'origin_main' ? '直读 origin/main' : '本地台账';
      countLabel.textContent = '共 ' + items.length + ' 条已处理记录（' + srcTag + '）';
    }
    head.className = 'bta-tbl-head cols-processed';
    headFrag.append(
      node('span', '', '单号'),
      node('span', '', '缺陷标题与审计结论依据'),
      node('span', '', '最终处置状态'),
      node('span', '', '产出 / 关联用例'),
      node('span', 'bta-col-right', '审计日期'),
    );
    head.replaceChildren(headFrag);

    if (items.length === 0) {
      bodyFrag.append(node('div', 'empty-box', btaSearchQuery ? '未找到匹配的历史台账记录。' : '当前分类下暂无历史记录。'));
    } else {
      for (const item of items.slice(0, btaRenderLimit)) {
        const row = node('div', 'bta-tbl-row cols-processed');
        const link = node('a', 'bta-issue-link is-done mono tnum', '#' + item.issueNumber);
        link.href = item.url;
        link.target = '_blank';
        link.rel = 'noreferrer';

        const titleCell = node('div', 'bta-title-cell');
        const tEl = node('div', 'bta-row-title', item.title || ('#' + item.issueNumber));
        tEl.title = item.title || '';
        titleCell.append(tEl);
        if (item.rationale) {
          const rEl = node('div', 'bta-row-sub', item.rationale);
          rEl.title = item.rationale;
          titleCell.append(rEl);
        }

        const pillTone = (item.outcome === 'implemented' || item.outcome === 'covered_e2e') ? 'ok'
          : (item.outcome === 'stale_refresh' || item.outcome === 'spec_committed') ? 'info'
          : item.outcome === 'vdev_blocked' ? 'warn'
          : 'neutral';
        const pillWrap = node('div', '');
        pillWrap.append(node('span', 'bta-pill ' + pillTone, item.outcomeLabel));

        const casesText = item.cases?.length
          ? (item.cases.length > 2 ? (item.cases[0] + ' 等 ' + item.cases.length + ' 项') : item.cases.join(', '))
          : '—';
        const casesEl = node('div', 'bta-col-cases mono', casesText);
        if (item.cases?.length) casesEl.title = item.cases.join(', ');

        row.append(
          link,
          titleCell,
          pillWrap,
          casesEl,
          node('div', 'bta-col-date mono tnum', btaFormatDateShort(item.auditedAt)),
        );
        bodyFrag.append(row);
      }
      if (items.length > btaRenderLimit) {
        const moreWrap = node('div', 'bta-load-more-row');
        const moreBtn = node('button', 'tool-btn', '展开更多历史记录（已显示 ' + btaRenderLimit + ' / ' + items.length + ' 条）');
        moreBtn.type = 'button';
        moreBtn.addEventListener('click', () => { btaRenderLimit += 300; btaRenderTable(proj); });
        moreWrap.append(moreBtn);
        bodyFrag.append(moreWrap);
      }
    }
  }

  body.replaceChildren(bodyFrag);
}

function btaRenderBottomBar(proj) {
  const activeBar = $('bta-bottom-active');
  const idleBar = $('bta-bottom-idle');
  if (!activeBar || !idleBar) return;

  const writable = btaIsWritable();
  const selectedList = [...btaSelectedIssues].sort((a, b) => b - a);
  const showActive = btaStage === 'pending' && selectedList.length > 0;
  activeBar.hidden = !showActive;
  idleBar.hidden = showActive;

  const footNote = $('bta-foot-note');
  const ledgerMeta = $('bta-ledger-source-meta');
  if (!showActive) {
    if (footNote) {
      footNote.textContent = !writable
        ? (btaData?.readonlyReason || '只读模式下仅支持浏览，请在本机打开看板发车。')
        : '在「待处理」勾选任意条或点击「一键全选全部」即可展开底部并行发波条；所有批次阶段 1 必经双端预览审批卡确认。';
    }
    if (ledgerMeta) {
      const src = proj?.ledger?.ledgerSource === 'origin_main' ? '台账基线：origin/main' : '台账基线：本地工作区';
      ledgerMeta.textContent = src + (proj?.lastScannedAt ? (' · 同步 ' + btaFormatClockShort(proj.lastScannedAt)) : '');
    }
    return;
  }

  const badge = $('bta-sel-badge');
  if (badge) badge.textContent = '已选 ' + selectedList.length + ' 条';

  const chipsEl = $('bta-sel-chips');
  if (chipsEl) {
    const frag = document.createDocumentFragment();
    const idx = btaCandidateIndex(proj);
    for (const num of selectedList.slice(0, 6)) {
      const info = idx.get(num);
      const chip = node('span', 'bta-sel-chip mono');
      chip.append(node('span', '', '#' + num + (info?.inferredModule ? (' ' + info.inferredModule.split(' ')[0]) : '')));
      const rm = node('button', 'bta-sel-rm', '×');
      rm.type = 'button';
      rm.disabled = btaDispatching;
      rm.title = '移除 #' + num;
      rm.addEventListener('click', () => { btaSelectedIssues.delete(num); btaRenderModal(); });
      chip.append(rm);
      frag.append(chip);
    }
    if (selectedList.length > 6) {
      frag.append(node('span', 'bta-sel-more mono', '+' + (selectedList.length - 6) + ' 条'));
    }
    chipsEl.replaceChildren(frag);
  }

  const planHint = $('bta-sel-plan-hint');
  const estWaves = btaEstimateWaves(selectedList, proj);
  const par = Math.max(1, parseInt(String(btaParallelWaves || '3'), 10) || 3);
  if (planHint) {
    planHint.textContent = estWaves > 1
      ? ('将按模块自动拆为约 ' + estWaves + ' 波 · 最多 ' + Math.min(par, estWaves) + ' 路并行推进')
      : '单波直发 · 阶段 1 先出预览审批卡';
  }

  const goalSel = $('bta-stage-goal');
  if (goalSel) { goalSel.value = btaStageGoal; goalSel.disabled = !writable || btaDispatching; }
  const parSel = $('bta-parallel-waves');
  if (parSel) { parSel.value = btaParallelWaves; parSel.disabled = !writable || btaDispatching; }
  const wsSel = $('bta-wave-size');
  if (wsSel) { wsSel.value = btaWaveSize; wsSel.disabled = !writable || btaDispatching; }
  const nodeSel = $('bta-preferred-node');
  if (nodeSel) {
    const nodes = btaAvailableNodes();
    const frag = document.createDocumentFragment();
    const autoOpt = document.createElement('option');
    autoOpt.value = 'auto';
    autoOpt.textContent = '节点：双机自动并行';
    frag.append(autoOpt);
    for (const n of nodes) {
      const opt = document.createElement('option');
      opt.value = n;
      opt.textContent = n === 'local' ? '节点：指定本机 local' : ('节点：优先 ' + n);
      frag.append(opt);
    }
    nodeSel.replaceChildren(frag);
    nodeSel.value = btaPreferredNode;
    nodeSel.disabled = !writable || btaDispatching;
  }

  const advDrawer = $('bta-adv-drawer');
  if (advDrawer) advDrawer.hidden = !btaAdvOpen;
  const staleCb = $('bta-sync-stale-cb');
  const staleLbl = $('bta-sync-stale-label');
  if (staleCb) { staleCb.checked = btaSyncStaleLedger; staleCb.disabled = !writable || btaDispatching; }
  if (staleLbl) staleLbl.textContent = '随波顺手刷新主干已固化旧台账状态（' + (proj?.staleImplemented?.length || 0) + ' 项）';
  const labelsCb = $('bta-sync-labels-cb');
  if (labelsCb) { labelsCb.checked = btaSyncLabels; labelsCb.disabled = !writable || btaDispatching; }
  const noteInput = $('bta-operator-note');
  if (noteInput) {
    if (document.activeElement !== noteInput) noteInput.value = btaOperatorNote;
    noteInput.disabled = !writable || btaDispatching;
  }

  const dispatchBtn = $('bta-dispatch-btn');
  if (dispatchBtn) {
    dispatchBtn.disabled = !writable || btaDispatching || btaScanning || !proj?.supported;
    dispatchBtn.textContent = btaDispatching
      ? '派发中…'
      : estWaves > 1
        ? ('并行发车（' + selectedList.length + ' 条 / ' + estWaves + ' 波）')
        : ('发起转用例批次 (' + selectedList.length + ')');
  }
}

function btaRenderModal() {
  if (!btaModalOpen) return;
  const proj = btaCurrentProject();
  const writable = btaIsWritable();

  // Header
  const accessPill = $('bta-access-pill');
  if (accessPill) {
    accessPill.textContent = !btaData ? '读取中' : writable ? '本机可操作' : '仅观测（只读）';
    setClass(accessPill, 'ok', Boolean(btaData && writable));
    setClass(accessPill, 'readonly', Boolean(btaData && !writable));
  }
  const projSel = $('bta-project-select');
  if (projSel) {
    const list = btaData?.projects || [];
    projSel.hidden = list.length <= 1;
    if (list.length > 1) {
      const opts = document.createDocumentFragment();
      for (const p of list) {
        const opt = document.createElement('option');
        opt.value = p.projectId;
        opt.textContent = p.projectName;
        opt.selected = p.projectId === proj?.projectId;
        opts.append(opt);
      }
      projSel.replaceChildren(opts);
    }
  }

  const pendingTotal = proj ? btaAllPending(proj).length : 0;
  const inProgTotal = proj?.inProgress?.length || 0;
  const processedTotal = proj?.processed?.length || 0;
  const wakeupsTotal = proj?.wakeups?.length || 0;
  const staleTotal = proj?.staleImplemented?.length || 0;
  const grandTotal = pendingTotal + inProgTotal + processedTotal;

  // Compact coverage progress in header
  const covBar = $('bta-coverage-bar');
  if (covBar) {
    covBar.hidden = !proj?.supported || grandTotal === 0;
    if (!covBar.hidden) {
      const pct = Math.min(100, Math.round((processedTotal / Math.max(1, grandTotal)) * 100));
      const fill = $('bta-coverage-fill');
      if (fill) fill.style.width = pct + '%';
      const ratio = $('bta-coverage-ratio');
      if (ratio) ratio.textContent = processedTotal + ' / ' + grandTotal;
      const impl = $('bta-coverage-impl');
      if (impl && proj?.ledger) {
        impl.textContent = '· 已产出 ' + proj.ledger.generatedCasesTotal + ' 例';
      }
    }
  }

  // Scope segmented buttons & scan button
  if (typeof document !== 'undefined' && typeof document.querySelectorAll === 'function') {
    for (const btn of document.querySelectorAll('[data-bta-scope]')) {
      const active = btn.dataset.btaScope === btaScanMode;
      setClass(btn, 'active', active);
      btn.disabled = !writable || btaScanning || !proj?.supported;
    }
  }
  const issuesInput = $('bta-scan-issues');
  if (issuesInput) {
    issuesInput.hidden = btaScanMode !== 'issues';
    if (document.activeElement !== issuesInput) issuesInput.value = btaScanIssuesText;
    issuesInput.disabled = !writable || btaScanning;
  }
  const scanBtn = $('bta-scan-btn');
  const scanLbl = $('bta-scan-btn-label');
  const scanTime = $('bta-last-scan-pill');
  if (scanBtn) scanBtn.disabled = !writable || btaScanning || !proj?.supported || !proj?.scriptAvailable;
  if (scanLbl) scanLbl.textContent = btaScanning ? '扫描中…' : '↻ 刷新扫描';
  if (scanTime) scanTime.textContent = proj?.lastScannedAt ? btaFormatClockShort(proj.lastScannedAt) : '';

  // Three-stage lifecycle cards
  for (const [stKey, id] of [['pending', 'bta-stage-pending'], ['inprogress', 'bta-stage-inprogress'], ['processed', 'bta-stage-processed']]) {
    const el = $(id);
    if (el) {
      setClass(el, 'active', btaStage === stKey);
      if (typeof el.setAttribute === 'function') el.setAttribute('aria-selected', String(btaStage === stKey));
    }
  }
  const pNum = $('bta-pending-num');
  if (pNum) pNum.textContent = String(pendingTotal);
  const pWakeChip = $('bta-pending-wakeup-chip');
  if (pWakeChip) {
    pWakeChip.hidden = wakeupsTotal <= 0;
    pWakeChip.textContent = wakeupsTotal + ' 唤醒优先';
  }
  const pSub = $('bta-pending-sub');
  if (pSub) {
    pSub.textContent = proj?.lastScannedAt
      ? ('深度 ' + (proj.deepAudit?.length || 0) + ' · 轻量 ' + (proj.lightCheck?.length || 0) + ' · 支持全选并行分波')
      : '点击右上角「刷新扫描」拉取待处理缺陷';
  }

  const iNum = $('bta-inprog-num');
  if (iNum) iNum.textContent = String(inProgTotal);
  const iChip = $('bta-inprog-chip');
  const waitDecCnt = (proj?.inProgress || []).filter(x => x.stage === 'waiting_approval').length;
  if (iChip) {
    iChip.hidden = waitDecCnt <= 0;
    iChip.textContent = waitDecCnt + ' 条待拍板';
  }

  const dNum = $('bta-processed-num');
  if (dNum) dNum.textContent = String(processedTotal);
  const dChip = $('bta-processed-chip');
  if (dChip) {
    dChip.hidden = staleTotal <= 0;
    dChip.textContent = staleTotal + ' 例待刷新';
  }
  const dSub = $('bta-processed-sub');
  if (dSub && proj?.ledger) {
    const bs = proj.ledger.byStatus;
    dSub.textContent = '产例 ' + bs.NEEDS_E2E_CASE + ' · 已覆 ' + bs.COVERED_BY_EXISTING_E2E + ' · 单测 ' + bs.COVERED_BY_UNIT_TEST + ' · 阻塞 ' + bs.BLOCKED_BY_VDEV_GAP;
  }

  // Contextual Stale Ledger Banner
  const staleStrip = $('bta-stale-strip');
  if (staleStrip) {
    staleStrip.hidden = !proj?.supported || staleTotal <= 0;
    const stText = $('bta-stale-text');
    if (stText) {
      stText.textContent = '检测到 ' + staleTotal + ' 个历史产出用例已在 origin/main 固化实现，共享台账仍标为「原文已提交」。';
    }
    const syncBtn = $('bta-quick-sync-stale-btn');
    if (syncBtn) syncBtn.disabled = !writable || btaDispatching;
  }

  btaRenderLeftTree(proj);
  btaRenderTable(proj);
  btaRenderBottomBar(proj);
}

function btaBindEvents() {
  $('bta-trigger-btn')?.addEventListener('click', btaOpenModal);
  $('bta-modal-close')?.addEventListener('click', btaCloseModal);
  $('bta-modal-backdrop')?.addEventListener('click', event => {
    if (event?.target === $('bta-modal-backdrop')) btaCloseModal();
  });
  $('bta-project-select')?.addEventListener('change', event => {
    btaSelectedProjectId = event?.target?.value || '';
    btaSelectedIssues.clear();
    btaPendingModule = 'all';
    btaRenderModal();
  });

  if (typeof document !== 'undefined' && typeof document.querySelectorAll === 'function') {
    for (const card of document.querySelectorAll('[data-bta-stage]')) {
      card.addEventListener('click', () => {
        btaStage = card.dataset.btaStage || 'pending';
        btaRenderLimit = 200;
        btaRenderModal();
      });
    }
    for (const btn of document.querySelectorAll('[data-bta-scope]')) {
      btn.addEventListener('click', () => {
        const nextMode = btn.dataset.btaScope || 'recent';
        const changed = nextMode !== btaScanMode;
        btaScanMode = nextMode;
        btaRenderModal();
        // Auto-trigger scan when user switches between 近30天 and 全量增量 for one-click convenience
        if (changed && nextMode !== 'issues' && btaIsWritable() && !btaScanning) {
          void btaRunScan(nextMode);
        }
      });
    }
  }

  $('bta-scan-issues')?.addEventListener('input', event => { btaScanIssuesText = event?.target?.value || ''; });
  $('bta-scan-btn')?.addEventListener('click', () => { void btaRunScan(); });
  $('bta-search-input')?.addEventListener('input', event => {
    btaSearchQuery = event?.target?.value || '';
    btaRenderLimit = 200;
    btaRenderTable(btaCurrentProject());
  });

  $('bta-select-all-btn')?.addEventListener('click', () => {
    const proj = btaCurrentProject();
    if (!proj) return;
    const items = btaFilteredPending(proj);
    const allChecked = items.length > 0 && items.every(it => btaSelectedIssues.has(it.issueNumber));
    if (allChecked) {
      for (const it of items) btaSelectedIssues.delete(it.issueNumber);
    } else {
      for (const it of items) btaSelectedIssues.add(it.issueNumber);
      showToast('已全选当前视图全部 ' + items.length + ' 条待处理缺陷（将自动按模块并行分波）');
    }
    btaRenderModal();
  });
  $('bta-pick-top8-btn')?.addEventListener('click', () => {
    const proj = btaCurrentProject();
    if (!proj) return;
    for (const it of btaFilteredPending(proj).slice(0, 8)) btaSelectedIssues.add(it.issueNumber);
    btaRenderModal();
  });
  $('bta-clear-sel-btn')?.addEventListener('click', () => { btaSelectedIssues.clear(); btaRenderModal(); });

  $('bta-jump-stale-btn')?.addEventListener('click', () => {
    btaStage = 'processed';
    btaProcessedSub = 'stale_refresh';
    btaRenderModal();
  });
  $('bta-quick-sync-stale-btn')?.addEventListener('click', () => { void btaSubmitDispatch(true); });

  $('bta-stage-goal')?.addEventListener('change', event => { btaStageGoal = event?.target?.value || 'spec_pr'; });
  $('bta-parallel-waves')?.addEventListener('change', event => {
    btaParallelWaves = event?.target?.value || '3';
    btaRenderBottomBar(btaCurrentProject());
  });
  $('bta-wave-size')?.addEventListener('change', event => {
    btaWaveSize = event?.target?.value || '8';
    btaRenderBottomBar(btaCurrentProject());
  });
  $('bta-preferred-node')?.addEventListener('change', event => { btaPreferredNode = event?.target?.value || 'auto'; });
  $('bta-toggle-adv-btn')?.addEventListener('click', () => {
    btaAdvOpen = !btaAdvOpen;
    btaRenderBottomBar(btaCurrentProject());
  });
  $('bta-sync-stale-cb')?.addEventListener('change', event => { btaSyncStaleLedger = Boolean(event?.target?.checked); });
  $('bta-sync-labels-cb')?.addEventListener('change', event => { btaSyncLabels = Boolean(event?.target?.checked); });
  $('bta-operator-note')?.addEventListener('input', event => { btaOperatorNote = event?.target?.value || ''; });
  $('bta-dispatch-btn')?.addEventListener('click', () => { void btaSubmitDispatch(false); });

  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('keydown', event => {
      if (event?.key === 'Escape' && btaModalOpen) btaCloseModal();
    });
  }
}

btaBindEvents();
`;
