export { dashboardCss } from './ui-styles.js';
export { dashboardScript } from './ui-script.js';

export const dashboardHtml = String.raw`<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Agent Loop · 多代理工作台</title>
<link rel="stylesheet" href="/app.css">
<script src="/app.js" defer></script>
</head>
<body>
<div class="app" id="app">
  <header class="workbench-topbar topbar" id="workbench-topbar">
    <div class="topbar-left">
      <button type="button" class="icon-btn rail-toggle-btn" id="rail-toggle-btn" title="展开或收起侧边栏" aria-label="展开或收起侧边栏">☰</button>
      <a class="brand" href="/"><span class="brand-mark">A</span><span>Agent Loop</span></a>
      <select class="select-compact" id="project-filter" aria-label="按项目筛选">
        <option value="">全部项目</option>
      </select>
    </div>

    <div class="topbar-center">
      <div class="mode-switch" id="view-mode-switch" role="tablist" aria-label="视图模式">
        <button type="button" class="mode-btn cp-coord-mode-btn" id="mode-coord-btn" data-view-mode="coordinator" role="tab" aria-selected="false" title="打开当前项目协调者专属沟通工作区">
          <span class="cp-coord-dot" aria-hidden="true"></span>
          <span>协调者</span>
        </button>
        <button type="button" class="mode-btn active" id="mode-panorama-btn" data-view-mode="panorama" role="tab" aria-selected="true">全景态势</button>
        <button type="button" class="mode-btn" id="mode-focus-btn" data-view-mode="focus" role="tab" aria-selected="false">
          <span>专注连批</span>
          <span class="mode-badge tnum" id="attention-count-badge" hidden>0</span>
        </button>
      </div>
    </div>

    <div class="topbar-right">
      <button type="button" class="icon-btn icon-btn-text topbar-cmd-btn" id="cmd-palette-trigger" title="打开命令面板 (⌘K)" aria-label="打开命令面板">
        <span class="mono">⌘K</span>
      </button>
      <button type="button" class="icon-btn icon-btn-text new-task-btn" id="new-coord-task-btn" title="给项目协调者发新任务" aria-label="给项目协调者发新任务">＋ 新任务</button>
      <button type="button" class="rules-trigger-btn bta-trigger-btn" id="bta-trigger-btn" hidden title="0-Token 扫描已修复关闭缺陷并分波转自动化回归用例（轨道 D）">
        <span class="rules-trigger-icon" aria-hidden="true">⇄</span>
        <span class="rules-trigger-label">转用例</span>
        <span class="rules-trigger-count tnum" id="bta-trigger-badge" hidden></span>
      </button>
      <button type="button" class="cp-top-pill cp-delivery-pill" id="delivery-quick-btn" hidden title="定位并展开待合批验收 / PR 发车队列">
        <span class="cp-top-pill-dot" aria-hidden="true"></span>
        <span>合批发车</span>
        <span class="mono tnum" id="delivery-quick-count">0</span>
      </button>
      <button type="button" class="health-chip" id="runtime-chip" aria-haspopup="true" aria-expanded="false">
        <span class="dot" id="connection-dot"></span>
        <span id="connection-text" role="status">正在连接</span>
        <span class="chip-sep">·</span>
        <span class="dot" id="runtime-dot"></span>
        <span id="runtime-status">读取心跳…</span>
      </button>
      <span class="readonly-pill" id="readonly-pill" title="当前通过非本机地址访问：仅观测运行态势与决策状态，写操作已锁定">局域网只读 · 仅观测</span>
      <button type="button" class="rules-trigger-btn" id="intake-rules-btn" hidden title="查看并自定义 GitHub 自动接单规则">
        <span class="rules-trigger-icon" aria-hidden="true">⚙</span>
        <span class="rules-trigger-label">规则</span>
        <span class="rules-trigger-count tnum" id="intake-rules-badge" hidden></span>
      </button>
      <button type="button" class="rules-trigger-btn cp-stats-trigger-btn" id="stats-trigger-btn" title="查看多维运行态势、吞吐耗时、节点可靠度与人工介入统计">
        <span class="rules-trigger-icon" aria-hidden="true">▤</span>
        <span class="rules-trigger-label">统计</span>
      </button>
      <button type="button" class="icon-btn theme-btn" id="theme-toggle-btn" title="切换外观主题（跟随系统 / 暗夜 / 浅雾）" aria-label="切换外观主题">◐</button>
    </div>
  </header>

  <div class="shell" id="shell">
    <div class="shell-scrim" id="shell-scrim" hidden></div>

    <aside class="rail" id="rail" aria-label="任务状态与待拍板队列">
      <div id="page-error" class="stale-banner" role="alert" hidden></div>

      <div class="rail-personality" id="rail-panorama-body">
        <section class="control-bar" id="control-bar" aria-label="态势总览与筛选">
          <div class="filter-tools">
            <label class="search-box" title="快捷键 / 搜索，⌘K 打开命令面板">
              <span class="search-icon" aria-hidden="true">⌕</span>
              <input id="search" type="search" aria-label="搜索任务" placeholder="搜索单号、任务… (/)">
            </label>
            <button type="button" class="tool-btn archive-toggle-btn" id="toggle-archived" aria-pressed="false" title="显示或隐藏历史归档">归档</button>
          </div>
          <div class="kpi-filters" id="kpi-filters"></div>
        </section>

        <div class="rail-scroll" id="rail-scroll">
          <section class="coordinator-strip" aria-label="项目协调者常驻状态条">
            <div class="strip-label"><span>项目协调者</span></div>
            <div class="coord-list" id="coordinator-strip-list"></div>
          </section>
          <section class="delivery-queue-strip" id="delivery-queue-strip" aria-label="待合批验收与 PR 队列" hidden></section>
          <main class="primary-pane" id="primary-pane" aria-label="运行态势主视图"></main>
        </div>
      </div>

      <div class="rail-personality" id="rail-focus-body" hidden></div>
    </aside>

    <div class="split-sash" id="rail-sash" role="separator" aria-orientation="vertical" aria-label="调整左侧栏宽度" aria-controls="rail" aria-valuemin="260" aria-valuemax="520" aria-valuenow="340" tabindex="0" title="拖拽调整宽度 · 拖过下限收起 · 双击复原默认">
      <span class="split-sash-hud tnum" id="rail-sash-hud" aria-hidden="true">340px</span>
    </div>

    <div class="workspace" id="workspace">
      <section class="focus-inbox-pane" id="focus-inbox-pane" aria-label="专注连批决策工作台" hidden></section>

      <section class="workspace-empty" id="workspace-empty" aria-label="工作台欢迎引导">
        <div class="workspace-empty-card">
          <div class="workspace-empty-mark">A</div>
          <h1 class="workspace-empty-title">选择一个任务线程开始交互</h1>
          <p class="workspace-empty-sub">左侧按运行状态实时汇总全部协调者与业务任务。点选任意条目即可阅读实时输出、审批决策、直接发送指令或开启只读旁支追问。</p>
          <div class="workspace-empty-actions">
            <button type="button" class="empty-action-btn primary" id="empty-open-coord">与项目协调者对话</button>
            <button type="button" class="empty-action-btn" id="empty-open-cmd">打开命令面板 (⌘K)</button>
          </div>
        </div>
      </section>

      <div class="drawer-backdrop" id="drawer-backdrop"></div>

      <aside class="drawer closed" id="inspector-drawer" aria-label="任务对话与检视工作区" hidden>
        <div class="drawer-main" id="drawer-main">
          <header class="drawer-header" id="drawer-header">
            <div class="drawer-title-row">
              <h2 class="drawer-title" id="task-title"></h2>
              <span id="task-badge" class="status-badge"></span>
              <span id="task-node-badge" class="node-badge" hidden></span>
              <div class="cp-master-plan-wrap" id="master-plan-wrap" hidden>
                <button type="button" class="cp-master-plan-btn" id="master-plan-btn" aria-haspopup="true" aria-expanded="false" title="查看任务总体进度与整体计划清单">
                  <span>总进度</span>
                  <span class="cp-mp-bar" aria-hidden="true"><span class="cp-mp-fill" id="master-plan-fill"></span></span>
                  <span class="mono tnum" id="master-plan-text">0/0</span>
                  <span aria-hidden="true">▾</span>
                </button>
                <div class="cp-master-plan-popover" id="master-plan-popover" hidden></div>
              </div>
              <button type="button" class="cp-bottleneck-btn" id="bottleneck-jump-btn" hidden title="快速定位当前决定阻塞的静默轨道"></button>
            </div>
            <div class="drawer-header-actions">
              <button type="button" class="icon-btn icon-btn-text debug-toggle-btn" id="drawer-debug-toggle-btn" aria-expanded="false" aria-controls="drawer-debug-panel" title="展开或收起工程调试与日志过滤">⚙ 调试</button>
              <button type="button" class="icon-btn icon-btn-text side-toggle-btn" id="side-toggle-btn" title="旁支会话（只读隔离，不干扰主线程）" aria-label="旁支会话">
                <span>⑂</span>
                <span>旁支</span>
                <span class="side-count-badge tnum" id="side-head-count" hidden>0</span>
              </button>
              <button type="button" class="icon-btn" id="right-insp-toggle-btn" title="展开或收起右侧详情栏 (])" aria-label="文件与属性">◫</button>
              <button type="button" class="icon-btn icon-btn-text" id="copy" title="复制可见记录">复制</button>
              <button type="button" class="icon-btn icon-btn-close" id="drawer-close" title="关闭当前视图 (Esc)" aria-label="关闭抽屉">✕</button>
            </div>
          </header>

          <div class="drawer-subbar">
            <div class="drawer-tabs" id="drawer-tabs"></div>
            <span id="live-quiet-status" class="live-quiet-status following" hidden>● 实时同步中</span>
          </div>

          <div id="drawer-debug-panel" class="drawer-debug-panel" hidden>
            <div id="drawer-stream-toolbar" class="stream-toolbar" hidden>
              <div class="stream-filters" id="stream-filters"></div>
              <div class="stream-controls">
                <span id="event-count" class="tnum">0 条事件</span>
                <span id="follow-pill" class="follow-indicator following">● 粘底追踪中</span>
              </div>
            </div>
            <div class="debug-telemetry-row" id="debug-telemetry-row">
              <span class="debug-chip mono" id="debug-turn-chip">回合：无</span>
              <span class="debug-chip mono" id="debug-state-chip">执行态：未知</span>
              <span class="debug-chip mono" id="debug-route-chip">路由：默认</span>
            </div>
          </div>

          <div id="drawer-guidance-slot"></div>
          <section class="todo-dock" id="todo-dock" aria-label="实时执行计划" hidden></section>
          <section class="direct-chat-strip" id="direct-chat-strip" aria-label="最近直接问答" hidden></section>

          <div class="drawer-body-wrap">
            <div id="decision-view" class="drawer-scroll decision-view" hidden></div>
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

          <div class="composer-wrap" id="composer-wrap">
            <div class="composer-box" id="composer-box" hidden>
              <div class="cp-composer-status" id="composer-status-bar" hidden></div>
              <textarea class="composer-input" id="composer-input" rows="1" aria-label="发送消息" placeholder="直接输入指令，回车即可在步骤边界轮中热插话…（/btw 开启只读旁支）"></textarea>
              <div class="composer-bar">
                <div class="composer-left">
                  <span class="cp-composer-target-chip mono" id="composer-target-chip" hidden></span>
                  <select class="select-compact composer-target" id="composer-target" aria-label="发送对象"></select>
                  <button type="button" class="cp-btw-toggle" id="composer-btw-toggle" aria-pressed="false" title="切换 /btw 只读旁支追问（不干扰主回合）">⑂ /btw 旁支</button>
                  <div id="drawer-trust-slot" class="drawer-trust-slot" hidden></div>
                  <div id="effort-picker-slot" class="effort-picker-slot" hidden></div>
                  <span class="composer-identity mono" id="composer-identity"></span>
                </div>
                <button type="button" class="composer-send-btn" id="composer-send-btn" title="发送 (Enter)" aria-label="发送" disabled>↑</button>
              </div>
            </div>
            <div class="composer-readonly-bar" id="composer-readonly-bar" hidden>
              <span>🔒 局域网只读模式 · 仅观测运行态势与记录</span>
              <span class="composer-ro-trust" id="composer-ro-trust"></span>
            </div>
          </div>

          <footer class="drawer-footer">
            <span id="stream-status">等待选择</span>
            <span id="last-event">Enter 轮中热插话 · /btw 开启只读旁支</span>
          </footer>
        </div>

        <div class="split-sash" id="right-inspector-sash" role="separator" aria-orientation="vertical" aria-label="调整右侧检视栏宽度" aria-controls="right-inspector" aria-valuemin="300" aria-valuemax="600" aria-valuenow="368" tabindex="0" title="拖拽调整宽度 · 拖过下限收起 · 双击复原默认" hidden>
          <span class="split-sash-hud tnum" id="right-inspector-sash-hud" aria-hidden="true">368px</span>
        </div>

        <aside class="right-inspector closed" id="right-inspector" aria-label="文件、旁支会话与属性">
          <header class="right-insp-head">
            <div class="right-insp-tabs" role="tablist" aria-label="右侧检视视图">
              <button type="button" class="rinsp-tab" id="rinsp-tab-steps" data-rinsp-tab="steps" role="tab" aria-selected="false">
                <span id="rinsp-steps-label">步骤明细</span>
                <span class="rinsp-count tnum" id="rinsp-steps-count" hidden>0</span>
              </button>
              <button type="button" class="rinsp-tab active" id="rinsp-tab-file" data-rinsp-tab="file" role="tab" aria-selected="true">产物</button>
              <button type="button" class="rinsp-tab" id="rinsp-tab-side" data-rinsp-tab="side" role="tab" aria-selected="false">
                <span>旁支</span>
                <span class="rinsp-count tnum" id="rinsp-side-count" hidden>0</span>
              </button>
              <button type="button" class="rinsp-tab" id="rinsp-tab-info" data-rinsp-tab="info" role="tab" aria-selected="false">属性</button>
            </div>
            <button type="button" class="icon-btn icon-btn-close" id="rinsp-close-btn" title="折叠右侧详情栏 (])" aria-label="收起右侧栏">⇥</button>
          </header>

          <div class="right-insp-panel cp-rinsp-steps-panel" id="rinsp-panel-steps" hidden>
            <div class="cp-rinsp-steps-head" id="rinsp-steps-head"></div>
            <div class="cp-rinsp-steps-body" id="rinsp-steps-body"></div>
          </div>

          <div class="right-insp-panel" id="rinsp-panel-file">
            <div class="cp-startup-snapshot" id="rinsp-startup-snapshot" hidden></div>
            <div class="rinsp-empty" id="rinsp-file-empty">点击对话中的托管产物或补丁芯片，即可在此分屏只读预览。</div>
            <div class="artifact-sheet" id="artifact-sheet" hidden role="dialog" aria-label="只读产物预览">
              <header class="artifact-sheet-head">
                <div class="artifact-sheet-title-wrap">
                  <span class="artifact-sheet-kicker">只读产物预览</span>
                  <strong class="artifact-sheet-title mono" id="artifact-title"></strong>
                </div>
                <div class="artifact-sheet-actions">
                  <button type="button" class="icon-btn icon-btn-text" id="artifact-copy-path">复制路径</button>
                  <button type="button" class="icon-btn icon-btn-text" id="artifact-close">关闭</button>
                </div>
              </header>
              <div class="artifact-sheet-path mono" id="artifact-path"></div>
              <div class="drawer-scroll artifact-sheet-body" id="artifact-body"></div>
            </div>
          </div>

          <div class="right-insp-panel rinsp-panel-side" id="rinsp-panel-side" hidden>
            <div class="side-anchor-bar" id="side-anchor-bar"></div>
            <div class="side-messages" id="side-messages"></div>
            <div class="side-composer-wrap" id="side-composer-wrap"></div>
          </div>

          <div class="right-insp-panel rinsp-panel-info" id="rinsp-panel-info" hidden>
            <div class="info-section">
              <div class="info-section-title">归属与标签</div>
              <div class="drawer-breadcrumbs">
                <div class="crumb-trail" id="drawer-crumbs"></div>
              </div>
            </div>
            <div class="info-section">
              <div class="info-section-title">元信息</div>
              <div class="drawer-meta-strip">
                <button type="button" id="task-id" class="copy-chip" title="点击复制完整标识"></button>
                <span id="task-identity" class="identity-chip" hidden></span>
                <a id="source-link" class="ext-chip" target="_blank" rel="noreferrer" hidden>查看来源 ↗</a>
                <span id="updated-at" class="tnum meta-muted"></span>
                <span id="worker-count-meta" class="meta-muted" hidden></span>
              </div>
            </div>
            <div class="info-section">
              <div class="info-section-title">关联执行者</div>
              <div id="drawer-member-slot"></div>
            </div>
          </div>
        </aside>
      </aside>
    </div>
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

<div class="modal-backdrop cmd-backdrop" id="cmd-palette-backdrop" hidden>
  <section class="cmd-palette" id="cmd-palette" role="dialog" aria-modal="true" aria-label="命令面板">
    <input class="cmd-palette-input" id="cmd-palette-input" type="search" placeholder="搜索任务、单号或输入快捷命令…">
    <div class="cmd-palette-list" id="cmd-palette-list"></div>
  </section>
</div>

<div class="modal-backdrop" id="intake-modal-backdrop" hidden>
  <section class="intake-modal" id="intake-modal" role="dialog" aria-modal="true" aria-label="项目接单与交付规则">
    <header class="intake-modal-head">
      <div class="intake-modal-title-group">
        <div class="intake-modal-title-row">
          <h2 class="intake-modal-title">项目接单与交付规则</h2>
          <span class="intake-access-pill" id="intake-access-pill">读取中</span>
          <span class="intake-poll-pill tnum" id="intake-poll-pill" hidden></span>
          <span class="intake-dirty-pill" id="intake-dirty-pill" hidden>有未保存变更</span>
        </div>
        <p class="intake-modal-sub">
          <span class="intake-ratchet-tag">热生效</span>
          <span>接单规则受单向棘轮保护；验收与 PR 策略保存后即时同步项目协调者，不中断运行中任务。</span>
        </p>
      </div>
      <div class="intake-modal-head-actions">
        <select class="select-compact" id="intake-project-select" aria-label="选择配置项目" hidden></select>
        <button type="button" class="icon-btn icon-btn-close" id="intake-modal-close" title="关闭配置窗口 (Esc)" aria-label="关闭配置窗口">✕</button>
      </div>
    </header>
    <div class="intake-modal-tabbar" id="intake-modal-tabbar" role="tablist" aria-label="项目规则配置分类">
      <button type="button" class="intake-modal-tab active" id="intake-tab-intake" data-intake-tab="intake" role="tab" aria-selected="true">
        <span>接单筛选规则</span>
        <span class="intake-tab-dot" id="intake-tab-dot-intake" hidden></span>
      </button>
      <button type="button" class="intake-modal-tab" id="intake-tab-delivery" data-intake-tab="delivery" role="tab" aria-selected="false">
        <span>验收与 PR 交付策略</span>
        <span class="intake-tab-dot" id="intake-tab-dot-delivery" hidden></span>
      </button>
      <button type="button" class="intake-modal-tab" id="intake-tab-nodes" data-intake-tab="nodes" role="tab" aria-selected="false" hidden>
        <span>执行节点与并发</span>
        <span class="intake-tab-dot" id="intake-tab-dot-nodes" hidden></span>
      </button>
    </div>
    <div id="intake-modal-banner" class="intake-banner" role="alert" hidden></div>
    <div class="intake-modal-body">
      <section class="intake-editor-pane" aria-label="规则配置编辑">
        <div class="intake-tab-pane" id="intake-editor-intake">
          <div class="intake-pane-bar">
            <div class="intake-pane-heading">
              <strong>监听仓库与匹配流水线</strong>
              <span class="intake-pane-hint" id="intake-project-hint">工单按 ①→④ 顺序短路判定（自动跳过 PR），全部满足即进入项目协调者</span>
            </div>
            <button type="button" class="tool-btn intake-add-btn" id="intake-add-repo">+ 添加仓库</button>
          </div>
          <div class="intake-repo-list" id="intake-repo-list"></div>
          <div class="cp-intake-advanced" id="intake-advanced-governance"></div>
        </div>
        <div class="intake-tab-pane" id="intake-editor-delivery" hidden>
          <div class="intake-pane-bar">
            <div class="intake-pane-heading">
              <strong>真机验收与批量 PR 交付策略</strong>
              <span class="intake-pane-hint" id="delivery-project-hint">控制 Worker 完工后的真机攒批触发条件、节点偏好与合单 PR 护栏</span>
            </div>
            <button type="button" class="tool-btn" id="delivery-restore-defaults-btn">恢复默认推荐</button>
          </div>
          <div class="intake-delivery-editor" id="intake-delivery-editor"></div>
        </div>
        <div class="intake-tab-pane" id="intake-editor-nodes" hidden>
          <div class="intake-pane-bar">
            <div class="intake-pane-heading">
              <strong>本机与远端执行节点 · 并发与网络</strong>
              <span class="intake-pane-hint">修改各节点并发上限或网络地址后立即热生效，无需重启；超出上限的新任务自动排队，人工追问仍走优先通道</span>
            </div>
            <div class="remote-nodes-bar-actions">
              <button type="button" class="tool-btn" id="remote-nodes-refresh-btn" title="重新检测本机局域网网卡 IP">↻ 检测本机 IP</button>
              <button type="button" class="tool-btn intake-add-btn" id="remote-nodes-add-btn">+ 添加节点</button>
            </div>
          </div>
          <div class="remote-nodes-editor" id="remote-nodes-editor"></div>
        </div>
      </section>
      <aside class="intake-preview-pane" aria-label="策略预览与队列模拟">
        <div class="intake-tab-pane" id="intake-preview-intake">
          <div class="intake-pane-bar">
            <div class="intake-pane-heading">
              <div class="intake-pane-title-row">
                <strong>推测性执行计划</strong>
                <span class="intake-sync-pill tnum" id="intake-sync-pill" hidden></span>
              </div>
              <span class="intake-pane-hint">基于本地缓存即时干跑，不消耗远端 API 额度</span>
            </div>
            <button type="button" class="icon-btn icon-btn-text" id="intake-refresh-preview">↻ 重新测算</button>
          </div>
          <div class="intake-stale-bar" id="intake-stale-bar" hidden>
            <span class="intake-stale-dot" aria-hidden="true"></span>
            <span>规则刚变更，正在重算推测计划…（下方仍为上次结果，重算完成前已锁定保存）</span>
          </div>
          <div class="intake-preview-body" id="intake-preview-body"></div>
        </div>
        <div class="intake-tab-pane" id="intake-preview-delivery" hidden>
          <div class="intake-pane-bar">
            <div class="intake-pane-heading">
              <div class="intake-pane-title-row">
                <strong>交付策略预览与队列模拟</strong>
                <span class="intake-sync-pill tnum" id="delivery-sim-badge" hidden></span>
              </div>
              <span class="intake-pane-hint">对照当前项目待合批队列实时模拟触发条件与差异</span>
            </div>
          </div>
          <div class="intake-preview-body" id="intake-delivery-preview-body"></div>
        </div>
        <div class="intake-tab-pane" id="intake-preview-nodes" hidden>
          <div class="intake-pane-bar">
            <div class="intake-pane-heading">
              <div class="intake-pane-title-row">
                <strong>变更摘要、并发槽位与连通性体检</strong>
                <span class="intake-sync-pill" id="remote-nodes-status-pill" hidden></span>
              </div>
              <span class="intake-pane-hint">实时查看各节点并发占用与排队状态，支持保存前直测 SSH、远端 AGY 与回调</span>
            </div>
          </div>
          <div class="intake-preview-body" id="remote-nodes-preview-body"></div>
        </div>
      </aside>
    </div>
    <footer class="intake-modal-foot">
      <div class="intake-foot-status" id="intake-dirty-note">加载配置中…</div>
      <div class="intake-foot-actions">
        <button type="button" class="tool-btn" id="intake-reset-btn" disabled>还原已保存</button>
        <button type="button" class="tool-btn" id="intake-cancel-btn">关闭</button>
        <button type="button" class="intake-save-btn" id="intake-save-btn" disabled>保存并立即生效</button>
      </div>
    </footer>

    <div class="intake-submodal-backdrop" id="intake-confirm-overlay" hidden>
      <div class="intake-submodal" role="alertdialog" aria-modal="true" aria-labelledby="intake-confirm-title">
        <div class="intake-submodal-head">
          <div class="intake-submodal-icon err" aria-hidden="true">!</div>
          <div>
            <h3 class="intake-submodal-title" id="intake-confirm-title">确认保存高风险自动接单规则？</h3>
            <p class="intake-submodal-desc">本次变更触发了高风险护栏，保存后将立即热生效并触发新一轮扫描。</p>
          </div>
        </div>
        <div class="intake-submodal-body" id="intake-confirm-body"></div>
        <div class="intake-submodal-foot">
          <button type="button" class="tool-btn" id="intake-confirm-cancel">返回继续调整</button>
          <button type="button" class="intake-save-btn danger" id="intake-confirm-proceed">确认热生效并立即扫描</button>
        </div>
      </div>
    </div>

    <div class="intake-submodal-backdrop" id="intake-unsaved-overlay" hidden>
      <div class="intake-submodal" role="alertdialog" aria-modal="true" aria-labelledby="intake-unsaved-title">
        <div class="intake-submodal-head">
          <div class="intake-submodal-icon warn" aria-hidden="true">!</div>
          <div>
            <h3 class="intake-submodal-title" id="intake-unsaved-title">当前有未保存的规则修改</h3>
            <p class="intake-submodal-desc" id="intake-unsaved-desc">继续操作将丢弃本次草稿，不会影响正在运行的自动接单规则。</p>
          </div>
        </div>
        <div class="intake-submodal-foot">
          <button type="button" class="tool-btn" id="intake-unsaved-discard">放弃修改并继续</button>
          <button type="button" class="intake-save-btn" id="intake-unsaved-stay">留在当前编辑</button>
        </div>
      </div>
    </div>
  </section>
</div>

<div class="cp-row-action-menu" id="cp-row-action-menu" hidden></div>

<div class="modal-backdrop" id="stats-modal-backdrop" hidden>
  <section class="cp-stats-modal" id="stats-modal" role="dialog" aria-modal="true" aria-label="多维运行与效能统计">
    <header class="cp-modal-head">
      <div class="cp-modal-title-group">
        <h2 class="cp-modal-title">工作台全景运行与效能统计</h2>
        <span class="status-badge running tnum" id="stats-runtime-pill">读取中</span>
      </div>
      <div class="cp-modal-head-actions">
        <div class="cp-seg-control" id="stats-range-switch" role="tablist" aria-label="统计周期">
          <button type="button" class="cp-seg-btn" data-stats-range="today">今日</button>
          <button type="button" class="cp-seg-btn active" data-stats-range="7d">近 7 天</button>
          <button type="button" class="cp-seg-btn" data-stats-range="30d">近 30 天</button>
        </div>
        <button type="button" class="icon-btn icon-btn-close" id="stats-modal-close" title="关闭统计面板 (Esc)" aria-label="关闭统计面板">✕</button>
      </div>
    </header>
    <div class="cp-modal-tabs" id="stats-tabbar" role="tablist" aria-label="统计维度">
      <button type="button" class="cp-modal-tab active" data-stats-tab="overview">交付效能与吞吐</button>
      <button type="button" class="cp-modal-tab" data-stats-tab="tokens">模型与上下文分析</button>
      <button type="button" class="cp-modal-tab" data-stats-tab="reliability">卡顿归因与节点可靠度</button>
      <button type="button" class="cp-modal-tab" data-stats-tab="hitl">人工介入与拍板效率</button>
    </div>
    <div class="cp-modal-body" id="stats-modal-body"></div>
    <footer class="cp-modal-foot">
      <span class="mono tnum" id="stats-modal-foot-meta">实时汇总自控制平面持久化账本</span>
      <button type="button" class="tool-btn" id="stats-modal-done">关闭</button>
    </footer>
  </section>
</div>

<div class="modal-backdrop" id="reassign-modal-backdrop" hidden>
  <section class="cp-reassign-modal" id="reassign-modal" role="dialog" aria-modal="true" aria-label="切换执行节点并生成改派轨道">
    <header class="cp-modal-head">
      <div class="cp-modal-title-group">
        <span class="cp-w-badge mono" id="reassign-source-badge">W?</span>
        <h2 class="cp-modal-title" id="reassign-modal-title">切换执行节点并生成接替轨道</h2>
      </div>
      <button type="button" class="icon-btn icon-btn-close" id="reassign-modal-close" title="关闭 (Esc)" aria-label="关闭">✕</button>
    </header>
    <div class="cp-modal-body" id="reassign-modal-body"></div>
    <footer class="cp-modal-foot">
      <span class="cp-modal-foot-hint">原轨道将安全收口并自动移交失败现场给新接替轨道</span>
      <div class="intake-foot-actions">
        <button type="button" class="tool-btn" id="reassign-modal-cancel">取消</button>
        <button type="button" class="intake-save-btn" id="reassign-modal-confirm">确认改派并移交现场</button>
      </div>
    </footer>
  </section>
</div>

<div class="modal-backdrop" id="bta-modal-backdrop" hidden>
  <section class="intake-modal bta-modal" id="bta-modal" role="dialog" aria-modal="true" aria-label="已修复缺陷转自动化回归用例">
    <!-- 1. Compact Single-Row Header -->
    <header class="bta-head">
      <div class="bta-head-left">
        <span class="bta-logo-mark" aria-hidden="true">⇄</span>
        <h2 class="bta-head-title">已修复缺陷转自动化用例</h2>
        <span class="bta-tag">轨道 D</span>
        <span class="intake-access-pill" id="bta-access-pill">读取中</span>
        <select class="select-compact" id="bta-project-select" aria-label="选择目标项目" hidden></select>
        <div class="bta-coverage-bar" id="bta-coverage-bar" hidden>
          <span>总闭环进度</span>
          <span class="bta-progress-track"><span class="bta-progress-fill" id="bta-coverage-fill"></span></span>
          <strong class="mono tnum" id="bta-coverage-ratio">0/0</strong>
          <span id="bta-coverage-impl"></span>
        </div>
      </div>
      <div class="bta-head-right">
        <div class="bta-seg-group" id="bta-scope-group" role="tablist" aria-label="扫描范围">
          <button type="button" class="bta-seg-btn active" data-bta-scope="recent">近 30 天</button>
          <button type="button" class="bta-seg-btn" data-bta-scope="all">全量增量</button>
          <button type="button" class="bta-seg-btn" data-bta-scope="issues">指定单号</button>
        </div>
        <input class="delivery-num-input mono bta-issues-inline" id="bta-scan-issues" type="text" placeholder="如 86, 142, 544" aria-label="指定单号" hidden>
        <button type="button" class="tool-btn bta-scan-btn" id="bta-scan-btn" title="同步 origin/main 并执行 0-Token 扫描">
          <span id="bta-scan-btn-label">↻ 刷新扫描</span>
          <span class="mono tnum bta-scan-time" id="bta-last-scan-pill"></span>
        </button>
        <button type="button" class="icon-btn icon-btn-close" id="bta-modal-close" title="关闭窗口 (Esc)" aria-label="关闭窗口">✕</button>
      </div>
    </header>

    <div id="bta-modal-banner" class="intake-banner" role="alert" hidden></div>

    <!-- 2. Three-Stage Lifecycle Switcher -->
    <div class="bta-stage-strip" role="tablist" aria-label="处理状态主视图">
      <button type="button" class="bta-stage-card stage-pending active" id="bta-stage-pending" data-bta-stage="pending" role="tab" aria-selected="true">
        <div class="bta-stage-info">
          <div class="bta-stage-title-row">
            <span class="bta-dot warn"></span>
            <span class="bta-stage-name">待处理</span>
            <span class="bta-stage-chip warn" id="bta-pending-wakeup-chip" hidden></span>
          </div>
          <div class="bta-stage-sub" id="bta-pending-sub">需挑选分波审计 · 支持无上限一键全选</div>
        </div>
        <div class="bta-stage-num-box">
          <div class="bta-stage-num mono tnum" id="bta-pending-num">0</div>
          <div class="bta-stage-unit">条未审计</div>
        </div>
      </button>

      <button type="button" class="bta-stage-card stage-inprogress" id="bta-stage-inprogress" data-bta-stage="inprogress" role="tab" aria-selected="false">
        <div class="bta-stage-info">
          <div class="bta-stage-title-row">
            <span class="bta-dot info"></span>
            <span class="bta-stage-name">处理中</span>
            <span class="bta-stage-chip info" id="bta-inprog-chip" hidden></span>
          </div>
          <div class="bta-stage-sub" id="bta-inprog-sub">已派发运行或待预览审批（自动防重选）</div>
        </div>
        <div class="bta-stage-num-box">
          <div class="bta-stage-num mono tnum" id="bta-inprog-num">0</div>
          <div class="bta-stage-unit">条在途</div>
        </div>
      </button>

      <button type="button" class="bta-stage-card stage-processed" id="bta-stage-processed" data-bta-stage="processed" role="tab" aria-selected="false">
        <div class="bta-stage-info">
          <div class="bta-stage-title-row">
            <span class="bta-dot ok"></span>
            <span class="bta-stage-name">已处理</span>
            <span class="bta-stage-chip ok" id="bta-processed-chip" hidden></span>
          </div>
          <div class="bta-stage-sub" id="bta-processed-sub">共享台账已定案记录（全量可查）</div>
        </div>
        <div class="bta-stage-num-box">
          <div class="bta-stage-num mono tnum" id="bta-processed-num">0</div>
          <div class="bta-stage-unit">条已入账</div>
        </div>
      </button>
    </div>

    <!-- Contextual Stale Ledger Banner -->
    <div class="bta-stale-strip" id="bta-stale-strip" hidden>
      <div class="bta-stale-left">
        <span class="bta-stale-badge">台账同步提示</span>
        <span id="bta-stale-text"></span>
      </div>
      <div class="bta-stale-actions">
        <button type="button" class="bta-link-btn" id="bta-jump-stale-btn">查看明细 →</button>
        <button type="button" class="tool-btn" id="bta-quick-sync-stale-btn">一键发起台账刷新</button>
      </div>
    </div>

    <!-- 3. Master Split Body: Left Facet Tree + Right High-Density Table -->
    <div class="bta-body-grid">
      <aside class="bta-left-tree" id="bta-left-tree" aria-label="分类与模块导航"></aside>
      <div class="bta-right-pane">
        <div class="bta-toolbar">
          <div class="bta-search-wrap">
            <input class="bta-search-input" id="bta-search-input" type="search" placeholder="搜单号、标题、模块或关联用例号…">
            <span class="bta-muted mono tnum" id="bta-view-count"></span>
          </div>
          <div class="bta-quick-btns" id="bta-quick-btns">
            <button type="button" class="tool-btn bta-select-all-btn" id="bta-select-all-btn" title="无上限一键全选当前视图全部待处理缺陷，发车后由协调者自动按模块并行分波推进">一键全选全部</button>
            <button type="button" class="tool-btn" id="bta-pick-top8-btn">快选前 8 条</button>
            <button type="button" class="tool-btn" id="bta-clear-sel-btn">清空</button>
          </div>
        </div>
        <div class="bta-tbl-head" id="bta-tbl-head"></div>
        <div class="bta-tbl-body" id="bta-tbl-body"></div>
      </div>
    </div>

    <!-- 4. Contextual Bottom Dispatch Bar -->
    <footer class="bta-bottom-bar" id="bta-bottom-active" hidden>
      <div class="bta-bar-row">
        <div class="bta-sel-left">
          <span class="bta-sel-badge tnum" id="bta-sel-badge">已选 0 条</span>
          <div class="bta-sel-chips" id="bta-sel-chips"></div>
          <span class="bta-sel-plan-hint" id="bta-sel-plan-hint"></span>
        </div>
        <div class="bta-sel-right">
          <select class="bta-dark-select" id="bta-stage-goal" aria-label="交付终点">
            <option value="spec_pr">终点：落盘原文 + 自动化仓 PR（推荐）</option>
            <option value="spec_and_implement">终点：落盘后连跑轨道 B 固化验收</option>
            <option value="local_branch">终点：仅落盘至本地分支检视</option>
          </select>
          <select class="bta-dark-select" id="bta-parallel-waves" aria-label="并行波数">
            <option value="1">并行：1 路（串行）</option>
            <option value="2">并行：2 路并行</option>
            <option value="3" selected>并行：3 路并行（推荐）</option>
            <option value="4">并行：4 路并行</option>
            <option value="6">并行：6 路满载并行</option>
          </select>
          <select class="bta-dark-select" id="bta-preferred-node" aria-label="执行节点"></select>
          <button type="button" class="bta-dark-ghost-btn" id="bta-toggle-adv-btn">高级选项 ▾</button>
          <button type="button" class="bta-cta-light-btn" id="bta-dispatch-btn" disabled>发起转用例批次</button>
        </div>
      </div>
      <div class="bta-adv-drawer" id="bta-adv-drawer" hidden>
        <div class="bta-adv-col">
          <div class="bta-adv-inline-row">
            <label for="bta-wave-size">单波拆分粒度：</label>
            <select class="bta-dark-select" id="bta-wave-size">
              <option value="5">每波 5 条（精审）</option>
              <option value="8" selected>每波 8 条（推荐平衡）</option>
              <option value="10">每波 10 条</option>
              <option value="12">每波 12 条（高吞吐）</option>
            </select>
          </div>
          <label class="bta-dark-check">
            <input type="checkbox" id="bta-sync-labels-cb" checked>
            <span>落盘确认后幂等投影互斥 autotest:* 标签</span>
          </label>
          <label class="bta-dark-check">
            <input type="checkbox" id="bta-sync-stale-cb">
            <span id="bta-sync-stale-label">随波顺手刷新主干已固化旧台账状态</span>
          </label>
        </div>
        <div class="bta-adv-col">
          <input class="bta-adv-input" id="bta-operator-note" type="text" placeholder="补充要求（可选）：如 B07 优先简易法 4 路；某模块优先拆分无设备用例…">
          <div class="bta-adv-tip">多波并行时协调者优先并发不同业务模块，阶段 1 必经双端预览决策卡（8787 + 飞书）确认后才落盘。</div>
        </div>
      </div>
    </footer>

    <footer class="bta-bottom-bar idle" id="bta-bottom-idle">
      <span id="bta-foot-note">读取中…</span>
      <span class="mono tnum" id="bta-ledger-source-meta"></span>
    </footer>
  </section>
</div>

<div class="toast" id="toast" role="status" aria-live="polite"></div>
</body>
</html>`;
