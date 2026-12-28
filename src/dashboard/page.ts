export { dashboardCss } from './ui-styles.js';
export { dashboardScript } from './ui-script.js';

export const dashboardHtml = String.raw`<!doctype html>
<html lang="zh-CN" data-theme="dark">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Agent Loop · 监督控制与决策分诊工作台</title>
<link rel="stylesheet" href="/app.css">
<script src="/app.js" defer></script>
</head>
<body>
<div class="shell" id="shell">
  <header class="topbar">
    <div class="tb-left">
      <span class="brand">
        <span class="brand-dot" aria-hidden="true"></span>
        <span class="brand-name">Agent Loop</span>
      </span>
      <select class="proj-select" id="project-filter" aria-label="按项目筛选">
        <option value="">全部项目</option>
      </select>
      <span class="health-chip tnum" id="health-chip">
        <span class="health-dot" id="connection-dot"></span>
        <span id="connection-text" role="status">连接中</span>
        <span class="chip-sep" aria-hidden="true">·</span>
        <span id="runtime-status">读取心跳</span>
      </span>
      <span class="mode-badge readonly" id="mode-badge">只读模式</span>
    </div>
    <div class="tb-right">
      <button type="button" class="tb-btn triage-go" id="rapid-clear-btn" hidden></button>
      <button type="button" class="tb-btn" id="open-triage-btn" title="查看按仓库规则过滤后的未分诊开放 Issue">待分诊</button>
      <button type="button" class="tb-btn" id="open-rules-btn" title="查看并热编辑数据库项目规则与参考备忘">规则与备忘</button>
      <button type="button" class="tb-btn primary" id="open-dispatch-btn">+ 下达任务</button>
      <button type="button" class="tb-btn" id="open-coord-btn">协调者与槽位</button>
      <button type="button" class="tb-btn mono" id="open-cmdk-btn" title="打开命令面板 (⌘K)">⌘K</button>
      <button type="button" class="icon-btn" id="theme-btn" title="切换护眼主题（暖炭 / 柔雾石墨 / 浅色）" aria-label="切换主题">◐</button>
    </div>
  </header>

  <main class="main-scroll" id="main-scroll">
    <div class="canvas-inner">
      <div class="notice-bar" id="notice-bar" role="status" hidden>
        <span id="notice-text"></span>
        <span id="notice-right" class="tnum"></span>
      </div>

      <section class="kpi-strip" id="kpi-strip" aria-label="任务状态汇总"></section>

      <section class="toolbar" aria-label="筛选与视图切换">
        <div class="toolbar-left">
          <div class="search-wrap">
            <span class="search-icon" aria-hidden="true">⌕</span>
            <input class="search-input" id="search-input" type="search" aria-label="搜索任务" placeholder="搜索任务标题、进展摘要、执行节点、来源号…">
          </div>
          <select class="filter-select" id="kind-select" aria-label="按工作单元归属筛选">
            <option value="all">全部工作单元（业务 + 独立 + 协调者待办）</option>
            <option value="business_task">仅正式业务任务</option>
            <option value="standalone_worker">仅独立执行者</option>
            <option value="coordinator_item">仅协调者待办</option>
          </select>
          <button type="button" class="filter-chip" id="clear-filter-btn" hidden></button>
        </div>
        <div class="toolbar-right">
          <button type="button" class="filter-chip" id="only-pending-btn" aria-pressed="false">仅看待我处理</button>
          <div class="seg-tabs" id="view-mode-tabs" role="tablist" aria-label="全景视图模式">
            <button type="button" class="seg-tab active" id="view-list-btn" data-view-mode="list" role="tab" aria-selected="true">状态分组清单</button>
            <button type="button" class="seg-tab" id="view-board-btn" data-view-mode="board" role="tab" aria-selected="false">状态看板</button>
          </div>
        </div>
      </section>

      <section class="receipt-stack" id="receipts-host" aria-label="近期异步生效回执" hidden></section>
      <div id="calm-host" hidden></div>
      <section id="board-host" aria-label="全局任务总览"></section>
    </div>
  </main>
</div>

<div class="drawer-mask" id="drawer-mask" hidden></div>
<aside class="drawer" id="detail-drawer" aria-label="任务详情与排障抽屉" hidden>
  <div class="drawer-resize-handle" id="drawer-resize-handle" title="按住左右拖动调整详情宽度 · 双击还原默认宽度"></div>
  <header class="dr-head" id="dr-head"></header>
  <div class="dr-body" id="dr-body"></div>
  <footer class="dr-foot" id="dr-foot" hidden></footer>
</aside>

<div class="mask" id="modal-mask" hidden></div>

<div class="modal" id="dispatch-modal" role="dialog" aria-label="下达新任务或向协调者发指令" hidden>
  <div class="modal-head">
    <span>下达新任务 / 向协调者发指令</span>
    <button type="button" class="icon-btn" id="dispatch-close-btn" aria-label="关闭">✕</button>
  </div>
  <div class="modal-body">
    <label class="form-field">
      <span class="form-label">目标项目</span>
      <select class="fc-input" id="dispatch-project"></select>
    </label>
    <label class="form-field">
      <span class="form-label">任务目标或指令</span>
      <textarea class="fc-input" id="dispatch-text" rows="4" placeholder="描述任务目标、验收标准或约束，发送后协调者将自动建档并调度执行…"></textarea>
    </label>
    <div class="form-opts-row">
      <label class="inline-check">
        <input type="checkbox" id="dispatch-mirror" checked>
        <span>同步飞书项目群</span>
      </label>
      <label class="inline-check">
        <input type="checkbox" id="dispatch-interrupt">
        <span>协调者忙碌时打断当前回合</span>
      </label>
    </div>
    <div class="form-feedback" id="dispatch-feedback" role="alert" hidden></div>
  </div>
  <div class="modal-foot">
    <span class="muted-note">幂等入队 · 发送后可在异步回执区追踪投递状态</span>
    <div class="btn-row">
      <button type="button" class="btn-ghost" id="dispatch-cancel-btn">取消</button>
      <button type="button" class="btn-cta" id="dispatch-submit-btn">发送给协调者</button>
    </div>
  </div>
</div>

<div class="modal" id="coord-modal" role="dialog" aria-label="项目协调者健康与并发槽位" hidden>
  <div class="modal-head">
    <span>项目协调者与并发槽位负载</span>
    <button type="button" class="icon-btn" id="coord-close-btn" aria-label="关闭">✕</button>
  </div>
  <div class="modal-body" id="coord-modal-body"></div>
  <div class="modal-foot">
    <span class="muted-note">项目级待拍板与协调者审批已直接并入主列表顶部</span>
    <button type="button" class="btn-ghost" id="coord-done-btn">关闭</button>
  </div>
</div>

<div class="modal modal-wide" id="rules-modal" role="dialog" aria-label="项目规则与参考备忘热管理" hidden>
  <div class="modal-head">
    <div class="modal-head-left">
      <span>项目规则与参考备忘</span>
      <select class="proj-select modal-proj-select" id="rules-project-select" aria-label="切换规则所属项目"></select>
    </div>
    <button type="button" class="icon-btn" id="rules-close-btn" aria-label="关闭">✕</button>
  </div>
  <div class="modal-body" id="rules-modal-body"></div>
  <div class="modal-foot">
    <span class="muted-note">热规则在下一轮唤醒自动注入；修改立即持久化生效，无需重启实例</span>
    <button type="button" class="btn-ghost" id="rules-done-btn">关闭</button>
  </div>
</div>

<div class="modal modal-wide" id="triage-modal" role="dialog" aria-label="未分诊开放 Issue 队列" hidden>
  <div class="modal-head">
    <div class="modal-head-left">
      <span>未分诊缺陷队列</span>
      <select class="proj-select modal-proj-select" id="triage-project-select" aria-label="切换待分诊所属项目"></select>
    </div>
    <button type="button" class="icon-btn" id="triage-close-btn" aria-label="关闭">✕</button>
  </div>
  <div class="modal-body" id="triage-modal-body"></div>
  <div class="modal-foot">
    <span class="muted-note">已按当前仓库规则实时过滤，仅展示尚未关联业务任务的开放 Issue</span>
    <button type="button" class="btn-ghost" id="triage-done-btn">关闭</button>
  </div>
</div>

<div class="modal" id="cmdk-modal" role="dialog" aria-label="命令面板" hidden>
  <div class="cmdk-input-wrap">
    <span class="mono cmdk-caret" aria-hidden="true">›</span>
    <input class="cmdk-input" id="cmdk-input" aria-label="搜索命令或任务" placeholder="搜索任务、连续清空待办、切换清单/看板或切主题…">
    <span class="kbd">ESC</span>
  </div>
  <div class="cmdk-list" id="cmdk-list"></div>
</div>

<div class="toast" id="toast" role="status" aria-live="polite"></div>
</body>
</html>`;
