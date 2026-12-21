export { dashboardCss } from './ui-styles.js';
export { dashboardScript } from './ui-script.js';

export const dashboardHtml = String.raw`<!doctype html>
<html lang="zh-CN" data-theme="dark">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Agent Loop · 交互式工作台</title>
<link rel="stylesheet" href="/app.css">
<script src="/app.js" defer></script>
</head>
<body>
<div class="shell" id="shell">
  <aside class="sidebar" id="sidebar" aria-label="导航">
    <header class="sb-top">
      <div class="brand">
        <span class="brand-dot" aria-hidden="true"></span>
        <span class="brand-name">Agent Loop</span>
        <span class="brand-proj" id="brand-proj" hidden></span>
        <select class="proj-select" id="project-filter" aria-label="按项目筛选" hidden>
          <option value="">全部项目</option>
        </select>
      </div>
      <div class="sb-top-actions">
        <button type="button" class="icon-btn" id="theme-btn" title="切换主题（暖炭 / 柔雾石墨 / 浅色）" aria-label="切换主题">◐</button>
        <button type="button" class="icon-btn mono" id="open-cmdk-btn" title="打开命令面板 (⌘K)">⌘K</button>
      </div>
    </header>
    <div class="sb-scroll" id="sidebar-list"></div>
    <footer class="sb-foot">
      <span class="sb-foot-left">
        <span class="dot idle" id="connection-dot"></span>
        <span class="tnum" id="connection-text" role="status">连接中</span>
        <span class="foot-sep" aria-hidden="true">·</span>
        <span class="tnum" id="runtime-status">读取心跳</span>
      </span>
      <span class="mode-badge readonly" id="mode-badge">只读模式</span>
    </footer>
    <div class="sb-resizer" id="sb-resizer" role="separator" aria-orientation="vertical" aria-label="拖动调整左侧栏宽度" title="拖动调整左侧栏宽度（双击重置）"></div>
  </aside>

  <main class="main" id="main-stage">
    <header class="topbar">
      <div class="tb-left">
        <button type="button" class="icon-btn" id="toggle-sb-btn" title="收起或展开侧栏 ([)" aria-label="切换侧栏">◧</button>
        <span class="tb-code" id="tb-code">workbench</span>
        <span class="tb-slash" aria-hidden="true">/</span>
        <span class="tb-title" id="tb-title">Agent Loop</span>
        <span class="tb-badge" id="task-badge" hidden></span>
        <span class="node-badge" id="tb-node-badge" hidden></span>
      </div>
      <div class="tb-right">
        <button type="button" class="tb-btn warn" id="tb-urgent-btn" hidden></button>
        <button type="button" class="tb-btn" id="tb-tools-btn" title="展开或收起全部工具细节">展开工具</button>
        <button type="button" class="tb-btn" id="tb-inspect-btn" title="查看底层运行态与通道投递审计">透视</button>
        <button type="button" class="tb-btn" id="tb-cmdk-btn" title="打开命令面板 (⌘K)"><span class="kbd">⌘K</span></button>
      </div>
    </header>

    <div class="scope-bar" id="scope-bar" hidden>
      <div class="scope-tabs" id="scope-tabs"></div>
      <div class="scope-right tnum" id="scope-meta">
        <span id="scope-identity"></span>
        <span id="event-count">0 条事件</span>
        <span class="follow-pill following" id="follow-pill">● 粘底追踪中</span>
      </div>
    </div>

    <div class="notice-bar" id="notice-bar" role="status" hidden>
      <span id="notice-text"></span>
      <span id="notice-right" class="tnum"></span>
    </div>

    <section class="todo-dock" id="todo-dock" aria-label="实时任务进度" hidden></section>

    <div class="stream-scroll" id="stream-scroll">
      <div class="stream-col" id="output" aria-label="实时输出日志流" tabindex="0"></div>
    </div>

    <button type="button" class="jump-btn" id="jump-btn" hidden>
      <span>↓ 最新输出</span>
      <span class="jump-count" id="jump-count" hidden></span>
    </button>

    <section class="composer-area" aria-label="消息与指令输入">
      <div class="composer-col">
        <div class="composer-target-bar" id="composer-target-bar">
          <div class="composer-target-left">
            <span class="composer-target-pill mode-coordinator" id="composer-target-pill">发给项目协调者</span>
            <span class="composer-scope-hint" id="composer-scope-hint">等待连接工作台…</span>
          </div>
          <button type="button" class="composer-switch-btn" id="composer-switch-coord" hidden>切回发给协调者</button>
        </div>
        <div class="composer-box" id="composer-box">
          <span class="composer-prompt-glyph" aria-hidden="true">›</span>
          <textarea class="composer-input" id="composer-input" rows="1" placeholder="向项目协调者发指令、追问或调整方向…"></textarea>
          <button type="button" class="composer-send" id="composer-send">发送</button>
        </div>
        <div class="composer-feedback" id="composer-feedback" role="alert" hidden></div>
        <div class="composer-meta">
          <span class="composer-meta-note" id="composer-status-note"></span>
          <div class="composer-opts">
            <label class="opt-toggle" id="mirror-opt-wrap">
              <input type="checkbox" id="mirror-chk" checked>
              <span id="mirror-chk-label">同步飞书群</span>
            </label>
            <button type="button" class="mode-cycle" id="interrupt-toggle" aria-pressed="false" title="切换忙碌时的发送策略">忙碌: 排队</button>
          </div>
        </div>
      </div>
    </section>
  </main>
</div>

<div class="mask" id="ins-mask" hidden></div>
<aside class="inspector" id="inspector" aria-label="底层透视与投递审计" hidden>
  <header class="ins-head">
    <span id="ins-title">底层透视与投递审计</span>
    <button type="button" class="icon-btn" id="ins-close" aria-label="关闭透视">✕</button>
  </header>
  <div class="ins-body" id="ins-body"></div>
</aside>

<div class="mask" id="cmdk-mask" hidden></div>
<div class="cmdk-modal" id="cmdk-modal" hidden role="dialog" aria-label="命令面板">
  <div class="cmdk-input-wrap">
    <span class="mono cmdk-caret" aria-hidden="true">›</span>
    <input class="cmdk-input" id="cmdk-input" aria-label="搜索命令或任务" placeholder="输入命令、切换任务或搜索执行者…">
    <span class="kbd">ESC</span>
  </div>
  <div class="cmdk-list" id="cmdk-list"></div>
</div>

<div class="toast" id="toast" role="status" aria-live="polite"></div>
</body>
</html>`;
