export { dashboardCss } from './ui-styles.js';
export { dashboardScript } from './ui-script.js';

export const dashboardHtml = String.raw`<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Agent Loop · 多代理运行态势观测台</title>
<link rel="stylesheet" href="/app.css">
<script src="/app.js" defer></script>
</head>
<body>
<div class="app" id="app">
  <header class="topbar">
    <div class="topbar-left">
      <a class="brand" href="/"><span class="brand-mark">a</span><span>Agent Loop</span></a>
      <span class="topbar-sep"></span>
      <span class="topbar-subtitle">多代理运行态势观测台</span>
      <span class="readonly-pill" title="看板不提供派单、审批或写操作按钮">只读观测</span>
    </div>
    <div class="topbar-right">
      <button type="button" class="health-chip" id="runtime-chip" aria-haspopup="true" aria-expanded="false">
        <span class="dot" id="connection-dot"></span>
        <span id="connection-text" role="status">正在连接</span>
        <span class="chip-sep">·</span>
        <span class="dot" id="runtime-dot"></span>
        <span id="runtime-status">读取心跳…</span>
      </button>
    </div>
  </header>

  <div id="page-error" class="stale-banner" role="alert" hidden></div>

  <section class="coordinator-strip" aria-label="项目协调者常驻状态条">
    <div class="strip-label"><span>项目协调者</span></div>
    <div class="coord-list" id="coordinator-strip-list"></div>
  </section>

  <section class="control-bar" aria-label="态势总览与筛选">
    <div class="kpi-filters" id="kpi-filters"></div>
    <div class="filter-tools">
      <label class="search-box" title="快捷键 / 快速搜索">
        <span class="search-icon" aria-hidden="true">⌕</span>
        <input id="search" type="search" aria-label="搜索任务" placeholder="搜索任务、Worker、项目、ID… (/)">
      </label>
      <select class="select-compact" id="project-filter" aria-label="按项目筛选">
        <option value="">全部项目</option>
      </select>
      <button type="button" class="tool-btn" id="toggle-archived" aria-pressed="false">含历史归档</button>
    </div>
  </section>

  <div class="workspace" id="workspace">
    <main class="primary-pane" id="primary-pane" aria-label="运行态势主视图"></main>
    <div class="drawer-backdrop" id="drawer-backdrop"></div>
    <aside class="drawer closed" id="inspector-drawer" aria-label="任务详情与实时输出抽屉" hidden>
      <div class="drawer-resizer" id="drawer-resizer" title="拖拽调整抽屉宽度"></div>
      <header class="drawer-header" id="drawer-header">
        <div class="drawer-breadcrumbs">
          <div class="crumb-trail" id="drawer-crumbs"></div>
          <div class="drawer-header-actions">
            <button type="button" class="icon-btn" id="copy" title="复制可见记录">复制记录</button>
            <button type="button" class="icon-btn icon-btn-close" id="drawer-close" title="关闭抽屉 (Esc)" aria-label="关闭抽屉">✕</button>
          </div>
        </div>
        <h2 class="drawer-title" id="task-title"></h2>
        <div class="drawer-meta-strip">
          <span id="task-badge" class="status-badge"></span>
          <span id="task-identity" class="identity-chip" hidden></span>
          <code id="task-id" class="meta-code"></code>
          <span id="updated-at" class="tnum"></span>
          <a id="source-link" class="source-ext-link" target="_blank" rel="noreferrer" hidden>查看来源 ↗</a>
        </div>
      </header>
      <div id="drawer-guidance-slot"></div>
      <div id="drawer-member-slot"></div>
      <div class="drawer-tabs" id="drawer-tabs"></div>
      <div id="drawer-stream-toolbar" class="stream-toolbar" hidden>
        <div class="stream-filters" id="stream-filters"></div>
        <div class="stream-controls">
          <span id="event-count" class="tnum">0 条事件</span>
          <span id="follow-pill" class="follow-indicator following">● 粘底追踪中</span>
        </div>
      </div>
      <div class="drawer-body-wrap">
        <div id="business-overview" class="drawer-scroll" hidden></div>
        <div id="output" class="drawer-scroll" aria-label="实时输出日志流" tabindex="0"></div>
        <div id="history" class="drawer-scroll" hidden></div>
        <div id="diagnostics" class="drawer-scroll" hidden></div>
        <div id="meta-view" class="drawer-scroll" hidden></div>
        <button type="button" class="jump-latest-btn" id="jump-latest-btn" hidden>
          <span>↓ 回到最新</span>
          <span class="jump-latest-count" id="jump-latest-count" hidden>0</span>
        </button>
      </div>
      <footer class="drawer-footer">
        <span id="stream-status" class="mono">等待选择</span>
        <span id="last-event">仅展示可见叙述与工具摘要 · 不含隐藏推理</span>
      </footer>
    </aside>
  </div>
</div>

<div class="popover" id="runtime-popover" hidden>
  <h4>
    <span>全局控制平面状态</span>
    <span class="status-badge idle" id="pop-health-badge">读取中</span>
  </h4>
  <dl class="meta-dl" id="runtime-meta-dl"></dl>
  <p id="runtime-detail" class="popover-note"></p>
  <code id="data-dir" class="popover-path"></code>
</div>

<div class="toast" id="toast" role="status" aria-live="polite"></div>
</body>
</html>`;
