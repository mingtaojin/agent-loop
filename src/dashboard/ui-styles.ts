export const dashboardCss = String.raw`/* =========================================================
   Agent Loop · Supervisory Control & Decision Triage Workbench
   Theme Tokens — 暖炭 / 柔雾石墨 / 极简浅色 三套护眼 Calm HMI
   ========================================================= */
:root,
[data-theme="dark"] {
  color-scheme: dark;
  --bg-canvas: #161513;
  --bg-panel: #1c1b18;
  --bg-surface: #22201d;
  --bg-surface-2: #292622;
  --bg-elevated: #2f2c27;
  --bg-hover: rgba(255, 248, 235, 0.045);
  --bg-active: rgba(255, 248, 235, 0.088);
  --bg-code: #121110;

  --border-hairline: rgba(255, 248, 235, 0.082);
  --border-subtle: rgba(255, 248, 235, 0.145);
  --border-strong: rgba(255, 248, 235, 0.28);

  --fg-primary: #ebe7df;
  --fg-secondary: #bcb5a8;
  --fg-muted: #908a7e;
  --fg-faint: #6c675d;

  --cta-bg: #ebe7df;
  --cta-fg: #161513;
  --cta-hover: #f7f4ee;

  --sig-warn: #eab458;
  --sig-warn-bg: rgba(234, 180, 88, 0.105);
  --sig-warn-border: rgba(234, 180, 88, 0.34);
  --sig-warn-fg: #f3c879;

  --sig-err: #ee766e;
  --sig-err-bg: rgba(238, 118, 110, 0.115);
  --sig-err-border: rgba(238, 118, 110, 0.38);
  --sig-err-fg: #f79b94;

  --sig-info: #7ab3f6;
  --sig-info-bg: rgba(122, 179, 246, 0.105);
  --sig-info-border: rgba(122, 179, 246, 0.32);
  --sig-info-fg: #a2cbfa;

  --sig-ok: #68c28d;
  --sig-ok-bg: rgba(104, 194, 141, 0.10);
  --sig-ok-border: rgba(104, 194, 141, 0.28);

  --calm-dot: #8693a3;
  --calm-track: rgba(255, 248, 235, 0.10);
  --calm-fill: #8d9eb4;

  --stall-warn-bg: rgba(234, 180, 88, 0.105);
  --stall-warn-border: rgba(234, 180, 88, 0.34);
  --stall-warn-fg: #f3c879;
  --stall-hard-bg: rgba(238, 118, 110, 0.115);
  --stall-hard-border: rgba(238, 118, 110, 0.38);
  --stall-hard-fg: #f79b94;

  --todo-bg: #1c1b18;
  --todo-border: rgba(255, 248, 235, 0.12);
  --todo-step-active-bg: rgba(255, 248, 235, 0.088);
  --todo-step-active-border: rgba(255, 248, 235, 0.18);
  --todo-progress-track: rgba(255, 248, 235, 0.10);
  --todo-progress-fill: #8d9eb4;
  --todo-badge-bg: rgba(255, 248, 235, 0.055);
  --todo-badge-border: rgba(255, 248, 235, 0.14);
  --todo-badge-fg: #bcb5a8;

  --node-local-bg: rgba(255, 248, 235, 0.052);
  --node-local-border: rgba(255, 248, 235, 0.13);
  --node-local-fg: #b4ada0;
  --node-remote-bg: rgba(122, 179, 246, 0.105);
  --node-remote-border: rgba(122, 179, 246, 0.28);
  --node-remote-fg: #9cc6f8;

  --overlay: rgba(10, 9, 8, 0.56);
  --shadow-drawer: -12px 0 42px rgba(0, 0, 0, 0.48);
  --shadow-modal: 0 24px 64px rgba(0, 0, 0, 0.56);
}

[data-theme="graphite"] {
  color-scheme: dark;
  --bg-canvas: #181c24;
  --bg-panel: #1d222b;
  --bg-surface: #232934;
  --bg-surface-2: #2a313e;
  --bg-elevated: #313948;
  --bg-hover: rgba(215, 226, 245, 0.048);
  --bg-active: rgba(215, 226, 245, 0.098);
  --bg-code: #12151b;

  --border-hairline: rgba(215, 226, 245, 0.09);
  --border-subtle: rgba(215, 226, 245, 0.16);
  --border-strong: rgba(215, 226, 245, 0.29);

  --fg-primary: #e5eaf2;
  --fg-secondary: #b6bfd0;
  --fg-muted: #8e98ad;
  --fg-faint: #6c768a;

  --cta-bg: #e5eaf2;
  --cta-fg: #14171e;
  --cta-hover: #f4f7fc;

  --sig-warn: #ecbc63;
  --sig-warn-bg: rgba(236, 188, 99, 0.11);
  --sig-warn-border: rgba(236, 188, 99, 0.35);
  --sig-warn-fg: #f4cd80;

  --sig-err: #f28179;
  --sig-err-bg: rgba(242, 129, 121, 0.12);
  --sig-err-border: rgba(242, 129, 121, 0.38);
  --sig-err-fg: #f9a19a;

  --sig-info: #82b9ff;
  --sig-info-bg: rgba(130, 185, 255, 0.11);
  --sig-info-border: rgba(130, 185, 255, 0.33);
  --sig-info-fg: #a9ceff;

  --sig-ok: #5ed491;
  --sig-ok-bg: rgba(94, 212, 145, 0.10);
  --sig-ok-border: rgba(94, 212, 145, 0.28);

  --calm-dot: #8695ab;
  --calm-track: rgba(215, 226, 245, 0.11);
  --calm-fill: #8c9eb8;

  --stall-warn-bg: rgba(236, 188, 99, 0.11);
  --stall-warn-border: rgba(236, 188, 99, 0.35);
  --stall-warn-fg: #f4cd80;
  --stall-hard-bg: rgba(242, 129, 121, 0.12);
  --stall-hard-border: rgba(242, 129, 121, 0.38);
  --stall-hard-fg: #f9a19a;

  --todo-bg: #1d222b;
  --todo-border: rgba(215, 226, 245, 0.13);
  --todo-step-active-bg: rgba(215, 226, 245, 0.098);
  --todo-step-active-border: rgba(215, 226, 245, 0.20);
  --todo-progress-track: rgba(215, 226, 245, 0.11);
  --todo-progress-fill: #8c9eb8;
  --todo-badge-bg: rgba(215, 226, 245, 0.06);
  --todo-badge-border: rgba(215, 226, 245, 0.15);
  --todo-badge-fg: #b6bfd0;

  --node-local-bg: rgba(215, 226, 245, 0.06);
  --node-local-border: rgba(215, 226, 245, 0.14);
  --node-local-fg: #b6bfd0;
  --node-remote-bg: rgba(130, 185, 255, 0.11);
  --node-remote-border: rgba(130, 185, 255, 0.28);
  --node-remote-fg: #a9ceff;

  --overlay: rgba(8, 10, 16, 0.56);
  --shadow-drawer: -12px 0 42px rgba(0, 0, 0, 0.50);
  --shadow-modal: 0 24px 64px rgba(0, 0, 0, 0.56);
}

[data-theme="light"] {
  color-scheme: light;
  --bg-canvas: #f5f7fa;
  --bg-panel: #ffffff;
  --bg-surface: #ffffff;
  --bg-surface-2: #f3f5f8;
  --bg-elevated: #ffffff;
  --bg-hover: rgba(15, 23, 42, 0.035);
  --bg-active: rgba(15, 23, 42, 0.072);
  --bg-code: #f1f3f6;

  --border-hairline: rgba(15, 23, 42, 0.08);
  --border-subtle: rgba(15, 23, 42, 0.13);
  --border-strong: rgba(15, 23, 42, 0.24);

  --fg-primary: #11141a;
  --fg-secondary: #434c5c;
  --fg-muted: #6f7887;
  --fg-faint: #9ca4b2;

  --cta-bg: #151922;
  --cta-fg: #ffffff;
  --cta-hover: #282e3b;

  --sig-warn: #b45309;
  --sig-warn-bg: rgba(180, 83, 9, 0.08);
  --sig-warn-border: rgba(180, 83, 9, 0.28);
  --sig-warn-fg: #9a4508;

  --sig-err: #c53030;
  --sig-err-bg: rgba(197, 48, 48, 0.08);
  --sig-err-border: rgba(197, 48, 48, 0.30);
  --sig-err-fg: #b42323;

  --sig-info: #2563eb;
  --sig-info-bg: rgba(37, 99, 235, 0.075);
  --sig-info-border: rgba(37, 99, 235, 0.26);
  --sig-info-fg: #1d4ed8;

  --sig-ok: #15803d;
  --sig-ok-bg: rgba(21, 128, 61, 0.08);
  --sig-ok-border: rgba(21, 128, 61, 0.24);

  --calm-dot: #7c8798;
  --calm-track: rgba(15, 23, 42, 0.09);
  --calm-fill: #64748b;

  --stall-warn-bg: rgba(180, 83, 9, 0.08);
  --stall-warn-border: rgba(180, 83, 9, 0.28);
  --stall-warn-fg: #9a4508;
  --stall-hard-bg: rgba(197, 48, 48, 0.08);
  --stall-hard-border: rgba(197, 48, 48, 0.30);
  --stall-hard-fg: #b42323;

  --todo-bg: #ffffff;
  --todo-border: rgba(15, 23, 42, 0.12);
  --todo-step-active-bg: rgba(15, 23, 42, 0.065);
  --todo-step-active-border: rgba(15, 23, 42, 0.16);
  --todo-progress-track: rgba(15, 23, 42, 0.09);
  --todo-progress-fill: #64748b;
  --todo-badge-bg: rgba(15, 23, 42, 0.045);
  --todo-badge-border: rgba(15, 23, 42, 0.12);
  --todo-badge-fg: #434c5c;

  --node-local-bg: rgba(15, 23, 42, 0.04);
  --node-local-border: rgba(15, 23, 42, 0.12);
  --node-local-fg: #4b5563;
  --node-remote-bg: rgba(37, 99, 235, 0.08);
  --node-remote-border: rgba(37, 99, 235, 0.24);
  --node-remote-fg: #1d4ed8;

  --overlay: rgba(15, 23, 42, 0.28);
  --shadow-drawer: -8px 0 32px rgba(15, 23, 42, 0.14);
  --shadow-modal: 0 20px 56px rgba(15, 23, 42, 0.16);
}

:root {
  --sans: -apple-system, BlinkMacSystemFont, "Inter", "SF Pro Text", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
  --mono: "JetBrains Mono", "SF Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  --radius-sm: 6px;
  --radius-md: 9px;
  --radius-lg: 12px;
}

* { box-sizing: border-box; }
html, body { height: 100%; margin: 0; padding: 0; overflow: hidden; }
body {
  font-family: var(--sans);
  font-size: 13.5px;
  line-height: 1.5;
  color: var(--fg-primary);
  background: var(--bg-canvas);
  -webkit-font-smoothing: antialiased;
}
button, input, textarea, select { font: inherit; color: inherit; }
button { cursor: pointer; border: 0; background: none; padding: 0; }
button:focus-visible, input:focus-visible, textarea:focus-visible, select:focus-visible {
  outline: 1.5px solid var(--border-strong);
  outline-offset: 2px;
}
a { color: var(--sig-info-fg); text-decoration: none; }
a:hover { text-decoration: underline; }
code {
  font-family: var(--mono);
  font-size: 0.92em;
  padding: 1px 4px;
  border-radius: 4px;
  background: var(--bg-code);
}
[hidden] { display: none !important; }
.mono { font-family: var(--mono); }
.tnum { font-variant-numeric: tabular-nums; }

::-webkit-scrollbar { width: 7px; height: 7px; }
::-webkit-scrollbar-track { background: transparent; }
::-webkit-scrollbar-thumb { background: var(--border-subtle); border-radius: 99px; }
::-webkit-scrollbar-thumb:hover { background: var(--border-strong); }

/* =========================================================
   Single Full-Width Canvas (零侧边栏)
   ========================================================= */
.shell {
  display: flex;
  flex-direction: column;
  height: 100vh;
  width: 100vw;
  overflow: hidden;
}

.topbar {
  height: 48px;
  padding: 0 22px;
  border-bottom: 1px solid var(--border-hairline);
  background: var(--bg-panel);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  flex-shrink: 0;
}
.tb-left, .tb-right {
  display: flex;
  align-items: center;
  gap: 9px;
  min-width: 0;
}
.brand {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  font-weight: 600;
  font-size: 14.5px;
  letter-spacing: -0.01em;
  white-space: nowrap;
}
.brand-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--fg-primary);
  opacity: 0.85;
}
.proj-select {
  height: 28px;
  padding: 0 10px;
  border-radius: var(--radius-sm);
  background: var(--bg-surface);
  border: 1px solid var(--border-subtle);
  color: var(--fg-primary);
  font-size: 12.5px;
  cursor: pointer;
  max-width: 220px;
}
.health-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11.5px;
  color: var(--fg-muted);
  padding: 2px 9px;
  border-radius: 99px;
  background: var(--bg-hover);
  white-space: nowrap;
}
.health-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--calm-dot);
}
.health-dot.ok { background: var(--sig-ok); }
.health-dot.warn { background: var(--sig-warn); }
.health-dot.err { background: var(--sig-err); }
.chip-sep { opacity: 0.45; }

.mode-badge {
  display: inline-flex;
  align-items: center;
  padding: 1px 7px;
  border-radius: 99px;
  font-size: 11px;
  font-weight: 500;
  white-space: nowrap;
  border: 1px solid var(--border-hairline);
  background: var(--bg-surface-2);
  color: var(--fg-muted);
}
.mode-badge.interactive {
  background: var(--sig-ok-bg);
  border-color: var(--sig-ok-border);
  color: var(--sig-ok);
}
.mode-badge.readonly {
  background: var(--bg-hover);
  color: var(--fg-muted);
}

.tb-btn {
  height: 29px;
  padding: 0 11px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-subtle);
  background: var(--bg-surface);
  color: var(--fg-secondary);
  font-size: 12px;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  white-space: nowrap;
  transition: background 0.12s ease, border-color 0.12s ease, color 0.12s ease;
}
.tb-btn:hover { background: var(--bg-elevated); color: var(--fg-primary); border-color: var(--border-strong); }
.tb-btn:disabled { opacity: 0.45; cursor: not-allowed; }
.tb-btn.primary {
  background: var(--cta-bg);
  color: var(--cta-fg);
  border-color: transparent;
  font-weight: 500;
}
.tb-btn.primary:hover { background: var(--cta-hover); color: var(--cta-fg); }
.tb-btn.triage-go {
  background: var(--sig-warn-bg);
  border-color: var(--sig-warn-border);
  color: var(--sig-warn-fg);
  font-weight: 600;
}
.tb-btn.triage-go:hover { filter: brightness(1.08); }
.tb-btn.triage-done {
  background: var(--sig-ok-bg);
  border-color: var(--sig-ok-border);
  color: var(--sig-ok);
}
.icon-btn {
  height: 29px;
  min-width: 29px;
  padding: 0 6px;
  border-radius: var(--radius-sm);
  border: 1px solid transparent;
  color: var(--fg-secondary);
  display: inline-flex;
  align-items: center;
  justify-content: center;
}
.icon-btn:hover { background: var(--bg-hover); color: var(--fg-primary); border-color: var(--border-hairline); }

.kbd {
  font-family: var(--mono);
  font-size: 10.5px;
  padding: 1px 5px;
  border-radius: 4px;
  border: 1px solid var(--border-subtle);
  color: var(--fg-muted);
}

/* =========================================================
   Main Scrollable Canvas
   ========================================================= */
.main-scroll {
  flex: 1;
  overflow-y: auto;
  padding: 14px 22px 32px;
}
.canvas-inner {
  max-width: 1520px;
  margin: 0 auto;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.notice-bar {
  padding: 8px 14px;
  border-radius: var(--radius-sm);
  background: var(--sig-warn-bg);
  border: 1px solid var(--sig-warn-border);
  color: var(--sig-warn-fg);
  font-size: 12px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}
.notice-bar.error {
  background: var(--sig-err-bg);
  border-color: var(--sig-err-border);
  color: var(--sig-err-fg);
}

/* Shared Dots, Pills, Badges */
.dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  flex-shrink: 0;
  background: var(--calm-dot);
}
.dot.warn { background: var(--sig-warn); }
.dot.err { background: var(--sig-err); }
.dot.info { background: var(--sig-info); }
.dot.ok { background: var(--sig-ok); }

.pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 1px 7px;
  border-radius: 99px;
  font-size: 11px;
  font-weight: 500;
  line-height: 1.45;
  white-space: nowrap;
  border: 1px solid var(--border-hairline);
  background: var(--bg-surface-2);
  color: var(--fg-secondary);
}
.pill.warn { background: var(--sig-warn-bg); border-color: var(--sig-warn-border); color: var(--sig-warn-fg); }
.pill.err { background: var(--sig-err-bg); border-color: var(--sig-err-border); color: var(--sig-err-fg); }
.pill.info { background: var(--sig-info-bg); border-color: var(--sig-info-border); color: var(--sig-info-fg); }
.pill.ok { background: var(--sig-ok-bg); border-color: var(--sig-ok-border); color: var(--sig-ok); }
.pill.calm { background: var(--bg-hover); border-color: var(--border-hairline); color: var(--fg-muted); }

.unit-tag {
  display: inline-flex;
  align-items: center;
  padding: 0 5px;
  height: 18px;
  border-radius: 4px;
  font-size: 10.5px;
  font-weight: 500;
  border: 1px solid var(--border-hairline);
  color: var(--fg-muted);
  background: var(--bg-surface-2);
  flex-shrink: 0;
}
.unit-tag.standalone { border-style: dashed; color: var(--fg-secondary); }
.unit-tag.coordinator { border-color: var(--sig-warn-border); color: var(--sig-warn-fg); background: var(--sig-warn-bg); }

.node-badge {
  display: inline-flex;
  align-items: center;
  padding: 0 6px;
  height: 19px;
  border-radius: 4px;
  font-family: var(--mono);
  font-size: 11px;
  white-space: nowrap;
}
.node-badge-local {
  background: var(--node-local-bg);
  border: 1px solid var(--node-local-border);
  color: var(--node-local-fg);
}
.node-badge-remote {
  background: var(--node-remote-bg);
  border: 1px solid var(--node-remote-border);
  color: var(--node-remote-fg);
}

.seg-tabs {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 2px;
  border-radius: 7px;
  background: var(--bg-surface);
  border: 1px solid var(--border-hairline);
}
.seg-tab {
  height: 25px;
  padding: 0 9px;
  border-radius: 5px;
  font-size: 12px;
  color: var(--fg-secondary);
  display: inline-flex;
  align-items: center;
  gap: 4px;
  white-space: nowrap;
}
.seg-tab:hover { color: var(--fg-primary); background: var(--bg-hover); }
.seg-tab.active { background: var(--bg-active); color: var(--fg-primary); font-weight: 600; }

/* =========================================================
   6-State KPI Strip & Filter Toolbar
   ========================================================= */
.kpi-strip {
  display: grid;
  grid-template-columns: repeat(6, minmax(0, 1fr));
  gap: 10px;
}
.kpi-card {
  padding: 9px 13px;
  border-radius: var(--radius-md);
  background: var(--bg-panel);
  border: 1px solid var(--border-hairline);
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  text-align: left;
  transition: border-color 0.12s ease, background 0.12s ease;
}
.kpi-card:hover { border-color: var(--border-strong); background: var(--bg-surface); }
.kpi-card.active { border-color: var(--border-strong); background: var(--bg-active); }
.kpi-card.tone-warn { border-top: 2px solid var(--sig-warn); }
.kpi-card.tone-err { border-top: 2px solid var(--sig-err); }
.kpi-card.tone-info { border-top: 2px solid var(--sig-info); }
.kpi-card.tone-calm { border-top: 2px solid var(--border-subtle); }
.kpi-label { font-size: 12px; color: var(--fg-secondary); white-space: nowrap; }
.kpi-num { font-size: 20px; font-weight: 700; line-height: 1; }
.kpi-card.tone-warn .kpi-num { color: var(--sig-warn-fg); }
.kpi-card.tone-err .kpi-num { color: var(--sig-err-fg); }
.kpi-card.tone-info .kpi-num { color: var(--sig-info-fg); }
.kpi-card.zero .kpi-num { color: var(--fg-faint); font-weight: 500; }

.toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}
.toolbar-left {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: 1;
  min-width: 280px;
  flex-wrap: wrap;
}
.search-wrap { position: relative; flex: 1; max-width: 380px; min-width: 210px; }
.search-icon {
  position: absolute;
  left: 10px;
  top: 50%;
  transform: translateY(-50%);
  color: var(--fg-faint);
  font-size: 12px;
  pointer-events: none;
}
.search-input {
  width: 100%;
  height: 30px;
  padding: 0 10px 0 28px;
  border-radius: var(--radius-sm);
  background: var(--bg-panel);
  border: 1px solid var(--border-subtle);
  font-size: 12.5px;
}
.search-input::placeholder { color: var(--fg-faint); }
.filter-select {
  height: 30px;
  padding: 0 9px;
  border-radius: var(--radius-sm);
  background: var(--bg-panel);
  border: 1px solid var(--border-subtle);
  color: var(--fg-secondary);
  font-size: 12px;
}
.toolbar-right { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }

.filter-chip {
  height: 28px;
  padding: 0 10px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-subtle);
  background: var(--bg-panel);
  color: var(--fg-secondary);
  font-size: 12px;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  white-space: nowrap;
}
.filter-chip:hover { border-color: var(--border-strong); color: var(--fg-primary); }
.filter-chip.active {
  background: var(--sig-warn-bg);
  border-color: var(--sig-warn-border);
  color: var(--sig-warn-fg);
  font-weight: 500;
}

/* Async Delivery Receipts */
.receipt-stack { display: flex; flex-direction: column; gap: 6px; }
.receipt-row {
  padding: 7px 12px;
  border-radius: var(--radius-sm);
  background: var(--bg-panel);
  border: 1px solid var(--border-hairline);
  border-left: 3px solid var(--calm-dot);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  font-size: 12px;
}
.receipt-row.confirmed { border-left-color: var(--sig-ok); }
.receipt-row.pending { border-left-color: var(--sig-info); }
.receipt-row.error { border-left-color: var(--sig-err); background: var(--sig-err-bg); border-color: var(--sig-err-border); }
.receipt-left { display: flex; align-items: center; gap: 8px; min-width: 0; flex-wrap: wrap; }
.receipt-right { display: flex; align-items: center; gap: 8px; flex-shrink: 0; }
.receipt-title { color: var(--fg-primary); font-weight: 500; }
.receipt-err { color: var(--sig-err-fg); font-size: 11.5px; }

/* Calm Cleared Micro Strip */
.calm-strip {
  padding: 8px 14px;
  border-radius: var(--radius-sm);
  background: var(--bg-panel);
  border: 1px solid var(--border-hairline);
  display: flex;
  align-items: center;
  gap: 9px;
  font-size: 12.5px;
  color: var(--fg-secondary);
}
.calm-check {
  width: 18px;
  height: 18px;
  border-radius: 50%;
  background: var(--sig-ok-bg);
  border: 1px solid var(--sig-ok-border);
  color: var(--sig-ok);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 11px;
  flex-shrink: 0;
}

/* =========================================================
   Full-Width Master Table + Inline Decision Expansion
   ========================================================= */
.master-board {
  background: var(--bg-panel);
  border: 1px solid var(--border-hairline);
  border-radius: var(--radius-md);
  overflow: hidden;
}
.m-thead {
  display: grid;
  grid-template-columns: 152px minmax(240px, 1.35fr) minmax(280px, 1.65fr) 172px 156px;
  gap: 14px;
  padding: 7px 16px;
  background: var(--bg-surface);
  border-bottom: 1px solid var(--border-hairline);
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.02em;
  color: var(--fg-faint);
}
.m-thead-actions { text-align: right; }
.m-group-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 6px 16px;
  background: var(--bg-canvas);
  border-top: 1px solid var(--border-hairline);
  border-bottom: 1px solid var(--border-hairline);
  font-size: 12px;
  font-weight: 600;
  color: var(--fg-secondary);
}
.m-group-head:first-of-type { border-top: 0; }
.m-group-head.tone-warn { color: var(--sig-warn-fg); }
.m-group-head.tone-err { color: var(--sig-err-fg); }
.m-group-head.tone-info { color: var(--sig-info-fg); }
.m-group-sub { font-size: 11px; font-weight: 400; color: var(--fg-muted); }

.m-item-wrap { border-bottom: 1px solid var(--border-hairline); }
.m-item-wrap:last-child { border-bottom: 0; }
.m-item-wrap.expanded { background: var(--bg-surface); }

.m-row {
  display: grid;
  grid-template-columns: 152px minmax(240px, 1.35fr) minmax(280px, 1.65fr) 172px 156px;
  gap: 14px;
  padding: 9px 16px;
  align-items: center;
  cursor: pointer;
  transition: background 0.1s ease;
}
.m-row:hover { background: var(--bg-hover); }
.m-item-wrap.expanded .m-row { background: var(--bg-active); }
.m-row.is-archived { opacity: 0.74; }

.col-status { display: flex; flex-direction: column; gap: 1px; min-width: 0; }
.st-line { display: flex; align-items: center; gap: 7px; font-size: 12.5px; font-weight: 500; white-space: nowrap; }
.st-line.warn { color: var(--sig-warn-fg); }
.st-line.err { color: var(--sig-err-fg); }
.st-line.info { color: var(--sig-info-fg); }
.st-line.calm { color: var(--fg-secondary); font-weight: 400; }
.st-age { font-size: 11px; color: var(--fg-muted); padding-left: 14px; }

.col-task { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.task-title-line { display: flex; align-items: center; gap: 6px; min-width: 0; }
.task-title {
  font-size: 13.5px;
  font-weight: 500;
  color: var(--fg-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.task-sub {
  font-size: 11.5px;
  color: var(--fg-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.col-summary { display: flex; flex-direction: column; gap: 1px; min-width: 0; }
.sum-main {
  font-size: 12.5px;
  color: var(--fg-secondary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.sum-main.strong { color: var(--fg-primary); }
.sum-src { font-size: 11px; color: var(--fg-faint); }

.col-exec { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
.exec-top { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.mini-prog { display: flex; align-items: center; gap: 6px; font-size: 11px; color: var(--fg-muted); }
.mini-bar { width: 56px; height: 4px; border-radius: 99px; background: var(--calm-track); overflow: hidden; }
.mini-bar-fill { height: 100%; background: var(--calm-fill); border-radius: 99px; }
.mini-bar-fill.err { background: var(--sig-err); }
.mini-bar-fill.warn { background: var(--sig-warn); }

.col-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 6px;
}
.act-btn {
  height: 25px;
  padding: 0 9px;
  border-radius: 5px;
  font-size: 11.5px;
  font-weight: 500;
  white-space: nowrap;
  transition: filter 0.12s ease, background 0.12s ease;
}
.act-btn.warn { background: var(--sig-warn-bg); border: 1px solid var(--sig-warn-border); color: var(--sig-warn-fg); }
.act-btn.err { background: var(--sig-err-bg); border: 1px solid var(--sig-err-border); color: var(--sig-err-fg); }
.act-btn.info { background: var(--sig-info-bg); border: 1px solid var(--sig-info-border); color: var(--sig-info-fg); }
.act-btn.ghost { border: 1px solid var(--border-hairline); color: var(--fg-muted); }
.act-btn.ghost:hover { border-color: var(--border-strong); color: var(--fg-primary); background: var(--bg-hover); }
.act-btn:hover { filter: brightness(1.08); }
.row-time { font-size: 11.5px; color: var(--fg-muted); margin-right: 4px; }

/* =========================================================
   Inline Decision Expansion Panel
   ========================================================= */
.inline-panel {
  padding: 14px 20px 16px 28px;
  border-top: 1px solid var(--border-hairline);
  border-left: 3px solid var(--sig-warn);
  background: var(--bg-surface);
  display: grid;
  grid-template-columns: minmax(0, 1.3fr) minmax(300px, 0.95fr);
  gap: 18px;
  align-items: start;
}
.inline-panel.in-drawer {
  border-radius: var(--radius-md);
  border: 1px solid var(--border-hairline);
  border-left: 3px solid var(--sig-warn);
  grid-template-columns: 1fr;
  padding: 13px 15px;
  gap: 12px;
}
.inline-panel.kind-incident { border-left-color: var(--sig-err); }
.inline-panel.kind-acceptance { border-left-color: var(--sig-info); }
.inline-panel.external-closed { border-left-color: var(--calm-dot); opacity: 0.85; }
@media (max-width: 1020px) {
  .inline-panel { grid-template-columns: 1fr; }
}

.ip-col { display: flex; flex-direction: column; gap: 10px; min-width: 0; }
.ip-badges { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.ip-title { margin: 0; font-size: 14.5px; font-weight: 600; line-height: 1.4; }
.ip-body { font-size: 12.5px; color: var(--fg-secondary); line-height: 1.6; white-space: pre-wrap; word-break: break-word; }

.kv-box {
  padding: 9px 11px;
  border-radius: var(--radius-sm);
  background: var(--bg-code);
  border: 1px solid var(--border-hairline);
  font-size: 12px;
  color: var(--fg-secondary);
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.kv-line { display: flex; gap: 9px; align-items: baseline; }
.kv-k { color: var(--fg-muted); font-size: 11px; min-width: 62px; flex-shrink: 0; }
.kv-code { font-family: var(--mono); font-size: 11.5px; color: var(--fg-primary); word-break: break-all; }

.dec-opts { display: flex; flex-direction: column; gap: 6px; }
.dec-opt {
  width: 100%;
  text-align: left;
  padding: 8px 10px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-hairline);
  background: var(--bg-panel);
  display: flex;
  align-items: flex-start;
  gap: 8px;
}
.dec-opt:hover { border-color: var(--border-strong); }
.dec-opt.selected { border-color: var(--sig-warn-border); background: var(--sig-warn-bg); }
.dec-radio { color: var(--fg-muted); line-height: 1.35; }
.dec-opt.selected .dec-radio { color: var(--sig-warn-fg); }
.dec-opt-body { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.dec-opt-head { display: flex; align-items: center; gap: 6px; font-size: 12.5px; font-weight: 500; flex-wrap: wrap; }
.dec-opt-desc { font-size: 11.5px; color: var(--fg-muted); white-space: pre-wrap; }

.fc-input {
  width: 100%;
  padding: 7px 10px;
  border-radius: var(--radius-sm);
  background: var(--bg-canvas);
  border: 1px solid var(--border-subtle);
  font-size: 12.5px;
}
.fc-input::placeholder { color: var(--fg-faint); }
textarea.fc-input { resize: vertical; }

.btn-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.btn-cta {
  height: 30px;
  padding: 0 13px;
  border-radius: var(--radius-sm);
  background: var(--cta-bg);
  color: var(--cta-fg);
  font-size: 12.5px;
  font-weight: 500;
  display: inline-flex;
  align-items: center;
  gap: 5px;
}
.btn-cta:hover { background: var(--cta-hover); }
.btn-cta:disabled { opacity: 0.45; cursor: not-allowed; }
.btn-ghost {
  height: 30px;
  padding: 0 10px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-subtle);
  color: var(--fg-secondary);
  font-size: 12px;
  display: inline-flex;
  align-items: center;
  gap: 5px;
}
.btn-ghost:hover { background: var(--bg-hover); color: var(--fg-primary); border-color: var(--border-strong); }
.btn-ghost:disabled { opacity: 0.45; cursor: not-allowed; }
.btn-ghost.danger { color: var(--sig-err-fg); border-color: var(--sig-err-border); }
.btn-ghost.danger:hover { background: var(--sig-err-bg); }
.inline-check { display: inline-flex; align-items: center; gap: 5px; font-size: 11.5px; color: var(--fg-muted); cursor: pointer; }
.ref-chips { display: flex; flex-wrap: wrap; gap: 6px; }
.ref-chip {
  font-family: var(--mono);
  font-size: 11px;
  padding: 2px 7px;
  border-radius: 4px;
  background: var(--bg-panel);
  border: 1px solid var(--border-hairline);
  color: var(--sig-info-fg);
  word-break: break-all;
}
.form-feedback {
  padding: 6px 10px;
  border-radius: var(--radius-sm);
  font-size: 12px;
  border: 1px solid var(--sig-err-border);
  background: var(--sig-err-bg);
  color: var(--sig-err-fg);
}
.form-feedback.ok {
  border-color: var(--sig-ok-border);
  background: var(--sig-ok-bg);
  color: var(--sig-ok);
}
.form-feedback.info {
  border-color: var(--sig-info-border);
  background: var(--sig-info-bg);
  color: var(--sig-info-fg);
}

/* =========================================================
   5-Column State Board View
   ========================================================= */
.board-grid {
  display: grid;
  grid-template-columns: repeat(5, minmax(220px, 1fr));
  gap: 12px;
  align-items: start;
  overflow-x: auto;
  padding-bottom: 4px;
}
.board-col {
  background: var(--bg-panel);
  border: 1px solid var(--border-hairline);
  border-radius: var(--radius-md);
  display: flex;
  flex-direction: column;
  min-height: 260px;
  overflow: hidden;
}
.board-col-head {
  padding: 9px 12px;
  border-bottom: 1px solid var(--border-hairline);
  background: var(--bg-surface);
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 12.5px;
  font-weight: 600;
}
.board-col-head.tone-warn { border-top: 2px solid var(--sig-warn); color: var(--sig-warn-fg); }
.board-col-head.tone-err { border-top: 2px solid var(--sig-err); color: var(--sig-err-fg); }
.board-col-head.tone-info { border-top: 2px solid var(--sig-info); color: var(--sig-info-fg); }
.board-col-head.tone-calm { border-top: 2px solid var(--border-subtle); color: var(--fg-secondary); }
.board-cards { padding: 9px; display: flex; flex-direction: column; gap: 8px; }
.b-card {
  padding: 10px 11px;
  border-radius: var(--radius-sm);
  background: var(--bg-surface);
  border: 1px solid var(--border-hairline);
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 6px;
  transition: border-color 0.12s ease, background 0.12s ease;
}
.b-card:hover { border-color: var(--border-strong); background: var(--bg-surface-2); }
.b-card-top { display: flex; align-items: center; justify-content: space-between; gap: 6px; font-size: 11px; }
.b-card-title { font-size: 13px; font-weight: 500; line-height: 1.4; color: var(--fg-primary); }
.b-card-sum { font-size: 11.5px; color: var(--fg-muted); line-height: 1.45; }
.b-card-foot { display: flex; align-items: center; justify-content: space-between; gap: 6px; font-size: 11px; color: var(--fg-faint); padding-top: 2px; }
.board-empty { padding: 20px 10px; text-align: center; font-size: 12px; color: var(--fg-faint); }

/* Archived Collapsible Section */
.archived-bar {
  background: var(--bg-panel);
  border: 1px solid var(--border-hairline);
  border-radius: var(--radius-md);
  overflow: hidden;
}
.archived-toggle {
  width: 100%;
  padding: 9px 16px;
  background: var(--bg-surface);
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 12.5px;
  color: var(--fg-secondary);
}
.archived-toggle:hover { background: var(--bg-hover); color: var(--fg-primary); }
.archived-more {
  width: 100%;
  padding: 9px;
  text-align: center;
  font-size: 12px;
  color: var(--fg-secondary);
  border-top: 1px solid var(--border-hairline);
  background: var(--bg-surface);
}
.archived-more:hover { background: var(--bg-hover); color: var(--fg-primary); }

.empty-state {
  padding: 36px 20px;
  text-align: center;
  background: var(--bg-panel);
  border: 1px solid var(--border-hairline);
  border-radius: var(--radius-md);
  color: var(--fg-muted);
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
}

/* =========================================================
   On-Demand Slide-Over Drawer (L2 概览交付 / L3 排障层)
   ========================================================= */
.drawer-mask {
  position: fixed;
  inset: 0;
  background: var(--overlay);
  z-index: 50;
}
.drawer {
  position: fixed;
  top: 0;
  right: 0;
  bottom: 0;
  width: min(760px, 94vw);
  background: var(--bg-panel);
  border-left: 1px solid var(--border-strong);
  box-shadow: var(--shadow-drawer);
  z-index: 55;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  transition: width 0.16s ease;
}
.drawer.full { width: min(1240px, 96vw); }
.dr-head {
  padding: 12px 18px;
  border-bottom: 1px solid var(--border-hairline);
  background: var(--bg-surface);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-shrink: 0;
  flex-wrap: wrap;
}
.dr-head-left { display: flex; flex-direction: column; gap: 3px; min-width: 0; flex: 1; }
.dr-title-row { display: flex; align-items: center; gap: 7px; min-width: 0; }
.dr-title {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.dr-sub { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 11.5px; color: var(--fg-muted); }
.dr-head-right { display: flex; align-items: center; gap: 8px; flex-shrink: 0; }

.dr-body {
  flex: 1;
  overflow-y: auto;
  padding: 16px 20px 24px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.dr-foot {
  padding: 9px 18px;
  border-top: 1px solid var(--border-hairline);
  background: var(--bg-surface);
  flex-shrink: 0;
}

.sec-card {
  background: var(--bg-surface);
  border: 1px solid var(--border-hairline);
  border-radius: var(--radius-md);
  padding: 13px 15px;
  display: flex;
  flex-direction: column;
  gap: 9px;
}
.sec-card-title {
  font-size: 13px;
  font-weight: 600;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.goal-details summary {
  cursor: pointer;
  font-size: 12px;
  color: var(--fg-muted);
}
.goal-body {
  margin-top: 7px;
  padding: 9px 11px;
  border-radius: var(--radius-sm);
  background: var(--bg-code);
  border: 1px solid var(--border-hairline);
  font-size: 12.5px;
  color: var(--fg-secondary);
  white-space: pre-wrap;
  word-break: break-word;
}

.worker-card {
  padding: 10px 12px;
  border-radius: var(--radius-sm);
  background: var(--bg-panel);
  border: 1px solid var(--border-hairline);
  display: flex;
  flex-direction: column;
  gap: 7px;
}
.worker-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.worker-title { font-size: 13px; font-weight: 500; }
.worker-meta { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; font-size: 11px; color: var(--fg-muted); }

.todo-list { display: flex; flex-direction: column; gap: 4px; }
.todo-progress-row { display: flex; align-items: center; gap: 8px; }
.todo-progress { width: 120px; height: 6px; accent-color: var(--todo-progress-fill); }
.todo-step {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 4px 8px;
  border-radius: 5px;
  font-size: 12px;
  color: var(--fg-secondary);
}
.todo-step.done { color: var(--fg-muted); }
.todo-step.active {
  background: var(--todo-step-active-bg);
  border: 1px solid var(--todo-step-active-border);
  color: var(--fg-primary);
  font-weight: 500;
}
.todo-step.stalled {
  background: var(--stall-warn-bg);
  border: 1px solid var(--stall-warn-border);
  color: var(--stall-warn-fg);
  font-weight: 500;
}
.todo-step.stalled-hard {
  background: var(--stall-hard-bg);
  border: 1px solid var(--stall-hard-border);
  color: var(--stall-hard-fg);
  font-weight: 500;
}
.todo-step-left { display: flex; align-items: center; gap: 7px; min-width: 0; }

.ms-list { display: flex; flex-direction: column; gap: 10px; }
.ms-row {
  display: grid;
  grid-template-columns: 58px minmax(0, 1fr);
  gap: 10px;
  padding-bottom: 9px;
  border-bottom: 1px solid var(--border-hairline);
  font-size: 12.5px;
}
.ms-row:last-child { border-bottom: 0; padding-bottom: 0; }
.ms-time { font-size: 11.5px; color: var(--fg-muted); padding-top: 2px; }
.ms-main { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.ms-head { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.ms-actor { font-size: 11.5px; color: var(--fg-muted); }
.ms-text { color: var(--fg-primary); white-space: pre-wrap; word-break: break-word; line-height: 1.55; }

/* L3 Diagnostics & Execution Trace */
.l3-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.l3-split { display: grid; grid-template-columns: minmax(0, 1.45fr) minmax(260px, 0.85fr); gap: 14px; align-items: start; }
@media (max-width: 920px) { .l3-split { grid-template-columns: 1fr; } }
.l3-stream {
  display: flex;
  flex-direction: column;
  gap: 8px;
  max-height: 58vh;
  overflow-y: auto;
  padding-right: 4px;
}
.l3-event {
  padding: 8px 10px;
  border-radius: var(--radius-sm);
  background: var(--bg-panel);
  border: 1px solid var(--border-hairline);
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 12px;
}
.l3-event.blocker { border-color: var(--sig-err-border); background: var(--sig-err-bg); }
.l3-event.waiting { border-color: var(--sig-warn-border); background: var(--sig-warn-bg); }
.l3-event-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 11px; color: var(--fg-muted); }
.l3-event-text { color: var(--fg-primary); white-space: pre-wrap; word-break: break-word; line-height: 1.5; }

.tool-group {
  border: 1px solid var(--border-hairline);
  border-radius: var(--radius-sm);
  background: var(--bg-code);
}
.tool-group summary {
  padding: 7px 10px;
  font-size: 12px;
  cursor: pointer;
  color: var(--fg-secondary);
}
.tool-group-body {
  border-top: 1px solid var(--border-hairline);
  padding: 8px 10px;
  font-family: var(--mono);
  font-size: 11.5px;
  color: var(--fg-muted);
  display: flex;
  flex-direction: column;
  gap: 4px;
  word-break: break-all;
}

.dl-grid { display: grid; grid-template-columns: 96px minmax(0, 1fr); gap: 6px 10px; font-size: 12px; }
.dl-k { color: var(--fg-muted); }
.dl-v { color: var(--fg-primary); word-break: break-all; }

.audit-item {
  padding: 7px 9px;
  border-radius: var(--radius-sm);
  background: var(--bg-panel);
  border: 1px solid var(--border-hairline);
  display: flex;
  flex-direction: column;
  gap: 3px;
  font-size: 11.5px;
}
.audit-head { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
.audit-preview { color: var(--fg-secondary); word-break: break-word; }

/* Drawer Quick Command Bar */
.qcmd-collapsed {
  width: 100%;
  height: 34px;
  padding: 0 11px;
  border-radius: var(--radius-sm);
  background: var(--bg-canvas);
  border: 1px solid var(--border-subtle);
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 12px;
  color: var(--fg-muted);
}
.qcmd-collapsed:hover { border-color: var(--border-strong); color: var(--fg-secondary); }
.qcmd-open { display: flex; flex-direction: column; gap: 8px; }
.qcmd-top { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
.qcmd-input-row { display: flex; gap: 8px; align-items: flex-end; }
.qcmd-meta { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }

/* =========================================================
   Modals & Toast
   ========================================================= */
.mask { position: fixed; inset: 0; background: var(--overlay); z-index: 65; }
.modal {
  position: fixed;
  top: 11vh;
  left: 50%;
  transform: translateX(-50%);
  width: min(600px, calc(100vw - 28px));
  background: var(--bg-elevated);
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-lg);
  box-shadow: var(--shadow-modal);
  z-index: 70;
  overflow: hidden;
  display: flex;
  flex-direction: column;
}
.modal-head {
  padding: 13px 16px;
  border-bottom: 1px solid var(--border-hairline);
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-weight: 600;
}
.modal-body {
  padding: 14px 16px;
  display: flex;
  flex-direction: column;
  gap: 11px;
  max-height: 68vh;
  overflow-y: auto;
}
.modal-foot {
  padding: 10px 16px;
  border-top: 1px solid var(--border-hairline);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}
.form-field { display: flex; flex-direction: column; gap: 4px; font-size: 12px; color: var(--fg-secondary); }
.form-label { font-weight: 500; }
.form-opts-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
.muted-note { font-size: 11.5px; color: var(--fg-muted); }

.coord-card {
  padding: 10px 12px;
  border-radius: var(--radius-sm);
  background: var(--bg-panel);
  border: 1px solid var(--border-hairline);
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.coord-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
.slot-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 8px 11px;
  border-radius: var(--radius-sm);
  background: var(--bg-panel);
  border: 1px solid var(--border-hairline);
  font-size: 12px;
}
.slot-bar-wrap { display: flex; align-items: center; gap: 8px; }
.slot-bar { width: 88px; height: 5px; border-radius: 99px; background: var(--calm-track); overflow: hidden; }
.slot-bar-fill { height: 100%; background: var(--calm-fill); border-radius: 99px; }
.slot-bar-fill.full { background: var(--sig-warn); }

.cmdk-input-wrap {
  padding: 11px 14px;
  border-bottom: 1px solid var(--border-hairline);
  display: flex;
  align-items: center;
  gap: 8px;
}
.cmdk-caret { color: var(--fg-muted); }
.cmdk-input {
  flex: 1;
  border: 0;
  background: transparent;
  outline: none;
  font-size: 13.5px;
}
.cmdk-list { max-height: 360px; overflow-y: auto; padding: 6px; }
.cmdk-item {
  width: 100%;
  text-align: left;
  padding: 8px 10px;
  border-radius: var(--radius-sm);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  font-size: 12.5px;
  color: var(--fg-secondary);
}
.cmdk-item:hover, .cmdk-item.active { background: var(--bg-active); color: var(--fg-primary); }
.cmdk-sub { font-size: 11px; color: var(--fg-faint); white-space: nowrap; }

.toast {
  position: fixed;
  right: 20px;
  bottom: 20px;
  padding: 8px 14px;
  border-radius: var(--radius-sm);
  background: var(--bg-elevated);
  border: 1px solid var(--border-strong);
  box-shadow: var(--shadow-modal);
  font-size: 12px;
  z-index: 90;
  opacity: 0;
  transform: translateY(8px);
  pointer-events: none;
  transition: opacity 0.16s ease, transform 0.16s ease;
}
.toast.show { opacity: 1; transform: translateY(0); }

@media (max-width: 1120px) {
  .kpi-strip { grid-template-columns: repeat(3, minmax(0, 1fr)); }
  .m-thead, .m-row { grid-template-columns: 136px minmax(200px, 1.3fr) minmax(200px, 1.4fr) 136px; }
  .col-exec, .m-thead > :nth-child(4) { display: none; }
}
@media (max-width: 720px) {
  .kpi-strip { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .topbar { padding: 0 12px; }
  .main-scroll { padding: 10px 12px 24px; }
}
`;
