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
  --sig-ok-fg: #84d8a5;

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
  --sig-ok-fg: #7ce2a8;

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
  --sig-ok-fg: #166534;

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
.pill.superseded { background: var(--bg-hover); border-color: var(--border-hairline); border-style: dashed; color: var(--fg-faint); }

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
.node-badge-unbound {
  background: var(--bg-surface-2);
  border: 1px dashed var(--border-strong);
  color: var(--fg-secondary);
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
   5-State KPI Strip & Filter Toolbar
   ========================================================= */
.kpi-strip {
  display: grid;
  grid-template-columns: repeat(5, minmax(0, 1fr));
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

.fc-field-label {
  font-size: 11.5px;
  font-weight: 500;
  color: var(--fg-muted);
}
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
   4-Column State Board View
   ========================================================= */
.board-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(240px, 1fr));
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
.b-card-top-left { display: inline-flex; align-items: center; gap: 5px; min-width: 0; flex-wrap: wrap; }
.b-card-sub {
  display: inline-flex;
  align-items: center;
  font-size: 10.5px;
  line-height: 1.25;
  padding: 1px 6px;
  border-radius: 5px;
  border: 1px solid var(--border-subtle);
  background: var(--bg-panel);
  color: var(--fg-secondary);
  white-space: nowrap;
}
.b-card-sub.warn { border-color: var(--sig-warn-border); background: var(--sig-warn-bg); color: var(--sig-warn-fg); }
.b-card-sub.err { border-color: var(--sig-err-border); background: var(--sig-err-bg); color: var(--sig-err-fg); }
.b-card-sub.info { border-color: var(--sig-info-border); background: var(--sig-info-bg); color: var(--sig-info-fg); }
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
  width: var(--drawer-width, min(760px, 64vw));
  min-width: 420px;
  max-width: 92vw;
  background: var(--bg-panel);
  border-left: 1px solid var(--border-strong);
  box-shadow: var(--shadow-drawer);
  z-index: 55;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  transition: width 0.16s ease;
}
.drawer.full { width: var(--drawer-width, min(1120px, 82vw)); }
.drawer.resizing { transition: none; }
.drawer-resize-handle {
  position: absolute;
  top: 0;
  bottom: 0;
  left: -4px;
  width: 9px;
  cursor: col-resize;
  z-index: 60;
  display: flex;
  align-items: center;
  justify-content: center;
  user-select: none;
}
.drawer-resize-handle::before {
  content: "";
  width: 3px;
  height: 52px;
  border-radius: 99px;
  background: transparent;
  transition: background 0.12s ease, height 0.12s ease;
}
.drawer-resize-handle:hover::before,
.drawer-resize-handle.dragging::before {
  background: var(--sig-info);
  height: 88px;
}
.drawer-resize-handle:hover,
.drawer-resize-handle.dragging {
  background: linear-gradient(90deg, transparent 2px, rgba(126, 183, 255, 0.22) 4px, transparent 7px);
}
body.is-col-resizing {
  cursor: col-resize !important;
  user-select: none !important;
}

.dr-head {
  padding: 14px 20px 12px;
  border-bottom: 1px solid var(--border-hairline);
  background: var(--bg-surface);
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  flex-shrink: 0;
  flex-wrap: wrap;
}
.dr-head-left { display: flex; flex-direction: column; gap: 6px; min-width: 0; flex: 1; }
.dr-title-row { display: flex; align-items: flex-start; gap: 8px; min-width: 0; }
.dr-title {
  margin: 0;
  font-size: 15.5px;
  font-weight: 600;
  line-height: 1.38;
  color: var(--fg-primary);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.dr-sub { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 12px; color: var(--fg-muted); }
.dr-sub-sep { color: var(--fg-faint); }
.dr-head-right { display: flex; align-items: center; gap: 8px; flex-shrink: 0; }

.ext-link-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 1px 8px;
  height: 21px;
  border-radius: 99px;
  font-size: 11.5px;
  background: var(--bg-hover);
  border: 1px solid var(--border-subtle);
  color: var(--sig-info-fg);
  transition: all 0.12s ease;
}
.ext-link-pill:hover {
  background: var(--sig-info-bg);
  border-color: var(--sig-info-border);
  text-decoration: none;
}

.dr-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 14px 18px 18px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.dr-body.focus-chat {
  overflow: hidden;
  padding: 12px 18px 12px;
}

.dr-foot {
  padding: 9px 18px 11px;
  border-top: 1px solid var(--border-subtle);
  background: var(--bg-surface);
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  gap: 7px;
  position: relative;
}
.dr-foot.composer-bar {
  border-top: 1px solid var(--border-strong);
}

.overview-top {
  display: flex;
  flex-direction: column;
  gap: 10px;
  flex-shrink: 0;
}

.hero-card {
  border-radius: var(--radius-md);
  background: var(--bg-surface);
  border: 1px solid var(--border-hairline);
  border-left: 3.5px solid var(--sig-info);
  padding: 13px 15px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.hero-card.tone-ok { border-left-color: var(--sig-ok); }
.hero-card.tone-warn { border-left-color: var(--sig-warn); }
.hero-card.tone-err { border-left-color: var(--sig-err); }
.hero-card.tone-calm { border-left-color: var(--calm-dot); }

.overview-substrip {
  border-top: 1px solid var(--border-hairline);
  padding-top: 9px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.overview-subhead {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.compact-exec-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  padding: 7px 10px;
  border-radius: 8px;
  background: var(--bg-panel);
  border: 1px solid var(--border-hairline);
}
.compact-exec-left {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
  flex: 1;
  flex-wrap: wrap;
}
.compact-exec-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--fg-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 320px;
}
.compact-exec-meta {
  display: flex;
  align-items: center;
  gap: 7px;
  flex-wrap: wrap;
  flex-shrink: 0;
}
.compact-exec-plan {
  padding: 8px 10px;
  border-radius: 8px;
  background: var(--bg-panel);
  border: 1px solid var(--border-hairline);
}
.compact-exec-details {
  margin-top: 8px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.prior-row {
  padding: 9px 11px;
  border-radius: 8px;
  background: var(--bg-panel);
  border: 1px solid var(--border-hairline);
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.prior-row.is-superseded {
  opacity: 0.72;
  border-style: dashed;
}
.overview-note-strip {
  padding: 7px 11px;
  border-radius: 7px;
  background: var(--bg-panel);
  border: 1px solid var(--border-hairline);
  font-size: 12px;
  color: var(--fg-secondary);
  display: flex;
  align-items: baseline;
  gap: 8px;
  line-height: 1.5;
}
.overview-note-strip.tone-err {
  border-color: var(--sig-err-border);
  background: var(--sig-err-bg);
  color: var(--sig-err-fg);
}
.overview-note-label {
  font-size: 11px;
  font-weight: 600;
  color: var(--fg-muted);
  background: var(--bg-surface-2);
  padding: 1px 6px;
  border-radius: 4px;
  flex-shrink: 0;
}
.overview-note-strip.tone-err .overview-note-label {
  color: var(--sig-err-fg);
  background: rgba(238, 118, 110, 0.14);
}
.prior-row-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.prior-row-brief {
  font-size: 12px;
  color: var(--fg-muted);
  line-height: 1.5;
}

.hero-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.hero-eyebrow {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--fg-muted);
  letter-spacing: 0.02em;
  display: flex;
  align-items: center;
  gap: 6px;
}
.hero-updated { font-size: 11.5px; color: var(--fg-muted); }
.hero-headline {
  font-size: 14px;
  font-weight: 500;
  color: var(--fg-primary);
  line-height: 1.6;
  word-break: break-word;
}
.hero-next {
  padding: 8px 11px;
  border-radius: 8px;
  background: var(--bg-panel);
  border: 1px solid var(--border-hairline);
  font-size: 12.5px;
  color: var(--fg-secondary);
  display: flex;
  align-items: baseline;
  gap: 8px;
  line-height: 1.5;
}
.hero-next-label {
  font-size: 11px;
  font-weight: 600;
  color: var(--sig-info-fg);
  background: var(--sig-info-bg);
  padding: 1px 6px;
  border-radius: 4px;
  flex-shrink: 0;
}
.hero-card.tone-warn .hero-next-label { color: var(--sig-warn-fg); background: var(--sig-warn-bg); }
.hero-card.tone-err .hero-next-label { color: var(--sig-err-fg); background: var(--sig-err-bg); }
.hero-card.tone-ok .hero-next-label { color: var(--sig-ok-fg); background: var(--sig-ok-bg); }

.disclosure {
  border-top: 1px solid var(--border-hairline);
  padding-top: 9px;
}
.disclosure.compact { border-top: 0; padding-top: 0; }
.disclosure summary {
  cursor: pointer;
  font-size: 12px;
  color: var(--fg-muted);
  list-style: none;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  user-select: none;
}
.disclosure summary::-webkit-details-marker { display: none; }
.disclosure summary:hover { color: var(--fg-primary); }
.disclosure summary::before {
  content: "▸";
  font-size: 11px;
  transition: transform 0.14s ease;
}
.disclosure[open] summary::before { transform: rotate(90deg); }
.disclosure-box {
  margin-top: 8px;
  padding: 10px 12px;
  border-radius: 7px;
  background: var(--bg-code);
  border: 1px solid var(--border-hairline);
  font-size: 12px;
  color: var(--fg-secondary);
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-word;
}
.manual-archive-disclosure {
  margin-top: 2px;
}
.manual-archive-disclosure summary {
  font-size: 11.5px;
  color: var(--fg-muted);
}
.manual-archive-body {
  margin-top: 8px;
  padding: 10px 12px;
  border-radius: var(--radius-sm);
  background: var(--bg-panel);
  border: 1px solid var(--border-hairline);
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.manual-archive-note {
  font-size: 11.5px;
  color: var(--fg-muted);
  line-height: 1.5;
}
.manual-outcome-row {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.manual-outcome-btn {
  height: 26px;
  padding: 0 10px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-subtle);
  background: var(--bg-surface);
  color: var(--fg-secondary);
  font-size: 12px;
  transition: all 0.12s ease;
}
.manual-outcome-btn:hover {
  border-color: var(--border-strong);
  color: var(--fg-primary);
}
.manual-outcome-btn.active {
  background: var(--sig-info-bg);
  border-color: var(--sig-info-border);
  color: var(--sig-info-fg);
  font-weight: 600;
}

.sec-card {
  background: var(--bg-surface);
  border: 1px solid var(--border-hairline);
  border-radius: var(--radius-md);
  padding: 14px 16px;
  display: flex;
  flex-direction: column;
  gap: 11px;
}
.sec-card-title,
.sec-head {
  font-size: 13px;
  font-weight: 600;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.sec-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--fg-primary);
  display: flex;
  align-items: center;
  gap: 7px;
}
.sec-count {
  font-size: 11px;
  padding: 0 6px;
  height: 18px;
  border-radius: 99px;
  background: var(--bg-surface-2);
  color: var(--fg-muted);
  display: inline-flex;
  align-items: center;
  font-weight: 500;
}
.sec-hint { font-size: 11.5px; font-weight: 400; color: var(--fg-muted); }

.artifact-grid {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.artifact-chip {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 6px 10px;
  border-radius: 8px;
  background: var(--bg-panel);
  border: 1px solid var(--border-hairline);
  font-size: 12px;
  color: var(--fg-primary);
  max-width: 100%;
  transition: all 0.12s ease;
}
.artifact-chip:hover {
  border-color: var(--border-strong);
  background: var(--bg-surface-2);
  text-decoration: none;
}
.artifact-chip.link { border-color: var(--sig-info-border); }
.artifact-chip.link:hover { background: var(--sig-info-bg); }
.art-kind {
  font-size: 10.5px;
  font-weight: 600;
  padding: 1px 5px;
  border-radius: 4px;
  background: var(--bg-surface-2);
  color: var(--fg-muted);
  flex-shrink: 0;
}
.art-kind.pr { background: var(--sig-ok-bg); color: var(--sig-ok-fg); }
.art-kind.issue,
.art-kind.ci,
.art-kind.release { background: var(--sig-info-bg); color: var(--sig-info-fg); }
.art-kind.branch,
.art-kind.commit { background: var(--sig-warn-bg); color: var(--sig-warn-fg); }
.art-label {
  font-weight: 500;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 240px;
}
.art-sub {
  font-family: var(--mono);
  font-size: 11px;
  color: var(--fg-muted);
  flex-shrink: 0;
}
.art-act {
  font-size: 11px;
  color: var(--fg-muted);
  flex-shrink: 0;
}

.round-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.round-card {
  border-radius: 9px;
  background: var(--bg-panel);
  border: 1px solid var(--border-hairline);
  overflow: hidden;
  transition: border-color 0.14s ease;
}
.round-card:hover { border-color: var(--border-subtle); }
.round-card.active-round {
  border-color: var(--sig-info-border);
  box-shadow: inset 3px 0 0 var(--sig-info);
}
.round-card.stalled-round {
  border-color: var(--sig-warn-border);
  box-shadow: inset 3px 0 0 var(--sig-warn);
}
.round-card.err-round {
  border-color: var(--sig-err-border);
  box-shadow: inset 3px 0 0 var(--sig-err);
}
.round-summary-head {
  width: 100%;
  text-align: left;
  padding: 12px 14px;
  display: flex;
  flex-direction: column;
  gap: 7px;
  cursor: pointer;
  transition: background 0.12s ease;
}
.round-summary-head:hover { background: var(--bg-hover); }
.round-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}
.round-title-wrap {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex: 1;
}
.current-owner-tag {
  font-size: 10.5px;
  font-weight: 600;
  padding: 1px 6px;
  border-radius: 4px;
  background: var(--sig-info-bg);
  color: var(--sig-info-fg);
  border: 1px solid var(--sig-info-border);
  flex-shrink: 0;
}
.round-index {
  font-size: 11px;
  font-weight: 600;
  color: var(--fg-muted);
  background: var(--bg-surface-2);
  border: 1px solid var(--border-hairline);
  padding: 1px 6px;
  border-radius: 5px;
  flex-shrink: 0;
}
.round-title {
  font-size: 13.5px;
  font-weight: 600;
  color: var(--fg-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.round-right {
  display: flex;
  align-items: center;
  gap: 7px;
  flex-shrink: 0;
}
.round-ask-btn {
  height: 22px;
  padding: 0 8px;
  border-radius: 6px;
  border: 1px solid var(--border-subtle);
  background: var(--bg-surface);
  color: var(--fg-secondary);
  font-size: 11px;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  transition: all 0.12s ease;
}
.round-ask-btn:hover {
  border-color: var(--sig-info-border);
  background: var(--sig-info-bg);
  color: var(--sig-info-fg);
}
.chevron {
  color: var(--fg-muted);
  font-size: 12px;
  width: 18px;
  height: 18px;
  display: grid;
  place-items: center;
  border-radius: 4px;
  transition: transform 0.15s ease;
}
.round-card.expanded .chevron { transform: rotate(90deg); }
.round-brief {
  font-size: 12.5px;
  color: var(--fg-secondary);
  line-height: 1.55;
  padding-left: 2px;
}
.round-meta-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  font-size: 11.5px;
  color: var(--fg-muted);
  padding-top: 2px;
}
.round-meta-left {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.mini-bar-fill.done { background: var(--sig-ok); }
.round-body {
  border-top: 1px solid var(--border-hairline);
  padding: 12px 14px 14px;
  background: rgba(0, 0, 0, 0.08);
  display: flex;
  flex-direction: column;
  gap: 12px;
}
[data-theme="light"] .round-body { background: #fafbfd; }

.history-toggle-btn {
  width: 100%;
  padding: 9px 12px;
  border-radius: 8px;
  background: var(--bg-panel);
  border: 1px dashed var(--border-subtle);
  color: var(--fg-muted);
  font-size: 12px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  transition: all 0.12s ease;
}
.history-toggle-btn:hover {
  border-color: var(--border-strong);
  color: var(--fg-primary);
  background: var(--bg-hover);
}
.history-toggle-left {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
}
.history-preview {
  color: var(--fg-faint);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 340px;
}
.history-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-left: 10px;
  border-left: 2px solid var(--border-hairline);
}

.conclusion-box {
  padding: 10px 12px;
  border-radius: 8px;
  background: var(--bg-surface);
  border: 1px solid var(--border-hairline);
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.conclusion-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 11.5px;
  color: var(--fg-muted);
}

.todo-list { display: flex; flex-direction: column; gap: 6px; }
.todo-progress-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.todo-progress-right {
  display: inline-flex;
  align-items: center;
  gap: 8px;
}
.todo-progress {
  width: 112px;
  height: 6px;
  accent-color: var(--sig-ok);
  border-radius: 99px;
}
.todo-progress.running { accent-color: var(--sig-info); }
.todo-progress.stalled { accent-color: var(--sig-warn); }
.todo-step {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 5px 9px;
  border-radius: 6px;
  font-size: 12.5px;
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
.todo-step.failed {
  background: var(--sig-err-bg);
  border: 1px solid var(--sig-err-border);
  color: var(--sig-err-fg);
}
.todo-step-left { display: flex; align-items: center; gap: 8px; min-width: 0; }
.step-ico {
  width: 16px;
  height: 16px;
  border-radius: 50%;
  display: grid;
  place-items: center;
  font-size: 10.5px;
  font-weight: 700;
  flex-shrink: 0;
}
.step-ico.done { background: var(--sig-ok-bg); color: var(--sig-ok-fg); border: 1px solid var(--sig-ok-border); }
.step-ico.active { background: var(--sig-info-bg); color: var(--sig-info-fg); border: 1px solid var(--sig-info-border); }
.step-ico.stalled { background: var(--sig-warn-bg); color: var(--sig-warn-fg); border: 1px solid var(--sig-warn-border); }
.step-ico.stalled-hard,
.step-ico.failed { background: var(--sig-err-bg); color: var(--sig-err-fg); border: 1px solid var(--sig-err-border); }
.step-ico.pending { border: 1px solid var(--border-subtle); color: var(--fg-faint); }

.filter-pills {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-wrap: wrap;
}
.f-pill {
  height: 23px;
  padding: 0 9px;
  border-radius: 99px;
  font-size: 11.5px;
  color: var(--fg-muted);
  border: 1px solid transparent;
  background: var(--bg-panel);
}
.f-pill:hover { color: var(--fg-primary); border-color: var(--border-hairline); }
.f-pill.active {
  background: var(--sig-info-bg);
  border-color: var(--sig-info-border);
  color: var(--sig-info-fg);
  font-weight: 500;
}

.model-chip {
  height: 22px;
  padding: 0 8px;
  border-radius: 6px;
  border: 1px solid var(--border-subtle);
  background: var(--bg-surface-2);
  color: var(--fg-secondary);
  font-size: 11px;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  white-space: nowrap;
  transition: all 0.12s ease;
}
.model-chip.editable:hover {
  border-color: var(--sig-info-border);
  background: var(--sig-info-bg);
  color: var(--fg-primary);
}
.model-chip-name { font-family: var(--mono); font-size: 11px; color: var(--fg-primary); }
.model-chip-sep { color: var(--fg-faint); }
.effort-tag {
  font-weight: 600;
  padding: 0 4px;
  border-radius: 3px;
  font-size: 10.5px;
}
.effort-tag.none,
.effort-tag.minimal,
.effort-tag.low,
.effort-tag.default { color: var(--fg-muted); background: var(--bg-hover); }
.effort-tag.medium { color: var(--sig-info-fg); background: var(--sig-info-bg); }
.effort-tag.high { color: var(--sig-warn-fg); background: var(--sig-warn-bg); }
.effort-tag.xhigh { color: var(--sig-err-fg); background: var(--sig-err-bg); }

.effort-popover {
  position: fixed;
  z-index: 120;
  width: 274px;
  padding: 10px;
  border-radius: 10px;
  background: var(--bg-elevated);
  border: 1px solid var(--border-strong);
  box-shadow: 0 16px 40px rgba(0, 0, 0, 0.45);
  display: flex;
  flex-direction: column;
  gap: 7px;
}
.effort-pop-head {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 0 2px 6px;
  border-bottom: 1px solid var(--border-hairline);
}
.effort-pop-title { font-size: 12px; font-weight: 600; color: var(--fg-primary); }
.effort-pop-sub { font-size: 11px; color: var(--fg-muted); font-family: var(--mono); }
.effort-opt-list { display: flex; flex-direction: column; gap: 4px; }
.effort-opt {
  width: 100%;
  text-align: left;
  padding: 7px 9px;
  border-radius: 7px;
  border: 1px solid transparent;
  background: var(--bg-panel);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  transition: all 0.12s ease;
}
.effort-opt:hover { border-color: var(--border-strong); background: var(--bg-surface-2); }
.effort-opt.active {
  border-color: var(--sig-info-border);
  background: var(--sig-info-bg);
}
.effort-opt-left { display: flex; flex-direction: column; gap: 1px; }
.effort-opt-name { font-size: 12px; font-weight: 600; color: var(--fg-primary); display: flex; align-items: center; gap: 6px; }
.effort-opt-desc { font-size: 11px; color: var(--fg-muted); }
.effort-pop-foot {
  font-size: 11px;
  color: var(--fg-muted);
  padding-top: 4px;
  border-top: 1px solid var(--border-hairline);
  line-height: 1.45;
}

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

.unified-chat-card {
  display: flex;
  flex-direction: column;
  gap: 10px;
  flex: 1 0 auto;
  min-height: 300px;
}
.unified-chat-card.is-focused {
  flex: 1 1 0;
  min-height: 0;
}
.focus-action-banner {
  padding: 8px 11px;
  border-radius: 8px;
  background: var(--sig-warn-bg);
  border: 1px solid var(--sig-warn-border);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  font-size: 12px;
  color: var(--sig-warn-fg);
  flex-shrink: 0;
}
.focus-action-banner.tone-info {
  background: var(--sig-info-bg);
  border-color: var(--sig-info-border);
  color: var(--sig-info-fg);
}
.focus-action-text {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  font-weight: 500;
}
.unified-chat-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  flex-shrink: 0;
}
.unified-chat-title-row {
  display: flex;
  align-items: center;
  gap: 9px;
  flex-wrap: wrap;
}
.unified-chat-tools {
  display: flex;
  align-items: center;
  gap: 7px;
  flex-wrap: wrap;
}
.compact-tool-btn {
  height: 24px;
  padding: 0 9px;
  font-size: 11.5px;
}
.link-subtle-btn {
  height: 24px;
  padding: 0 4px;
  font-size: 11.5px;
  color: var(--fg-muted);
}
.link-subtle-btn:hover { color: var(--sig-info-fg); text-decoration: underline; }

.ask-target-row {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.ask-target-chip {
  height: 25px;
  padding: 0 10px;
  border-radius: 99px;
  font-size: 11.5px;
  border: 1px solid var(--border-hairline);
  background: var(--bg-panel);
  color: var(--fg-muted);
  display: inline-flex;
  align-items: center;
  gap: 5px;
  transition: all 0.12s ease;
}
.ask-target-chip:hover { color: var(--fg-primary); border-color: var(--border-subtle); }
.ask-target-chip.active {
  background: var(--sig-info-bg);
  border-color: var(--sig-info-border);
  color: var(--sig-info-fg);
  font-weight: 500;
}
.ask-target-chip.history-chip {
  border-style: dashed;
  border-color: var(--sig-warn-border);
  background: var(--sig-warn-bg);
  color: var(--sig-warn-fg);
}
.ask-chip-dismiss {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 14px;
  height: 14px;
  border-radius: 50%;
  font-size: 11px;
  line-height: 1;
}
.ask-chip-dismiss:hover { background: rgba(0, 0, 0, 0.18); }

.unified-stream-wrap {
  position: relative;
  flex: 1 1 auto;
  min-height: 240px;
  display: flex;
  flex-direction: column;
}
.unified-chat-card.is-focused .unified-stream-wrap {
  min-height: 0;
}
.unified-stream {
  flex: 1 1 auto;
  min-height: 240px;
  max-height: 460px;
  overflow-y: auto;
  padding: 12px 14px;
  border-radius: 9px;
  background: var(--bg-code);
  border: 1px solid var(--border-hairline);
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.unified-chat-card.is-focused .unified-stream {
  min-height: 0;
  max-height: none;
}

.stream-divider {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 10px;
  padding: 2px 0;
}
.stream-divider::before,
.stream-divider::after {
  content: "";
  flex: 1;
  height: 1px;
  background: var(--border-hairline);
  max-width: 72px;
}
.stream-divider-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 2px 10px;
  border-radius: 99px;
  background: var(--bg-panel);
  border: 1px solid var(--border-hairline);
  font-size: 11.5px;
  color: var(--fg-muted);
  max-width: 88%;
  min-width: 0;
}
.stream-divider.tone-ok .stream-divider-pill { border-color: var(--sig-ok-border); }
.stream-divider.tone-warn .stream-divider-pill { border-color: var(--sig-warn-border); }
.stream-divider.tone-err .stream-divider-pill { border-color: var(--sig-err-border); }
.stream-divider-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--calm-dot);
  flex-shrink: 0;
}
.stream-divider-dot.ok { background: var(--sig-ok); }
.stream-divider-dot.info { background: var(--sig-info); }
.stream-divider-dot.warn { background: var(--sig-warn); }
.stream-divider-dot.err { background: var(--sig-err); }
.stream-divider-time {
  color: var(--fg-faint);
  flex-shrink: 0;
}
.stream-divider-text {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  color: var(--fg-secondary);
}

.ask-new-reply-pill {
  position: absolute;
  left: 50%;
  bottom: 10px;
  transform: translateX(-50%);
  height: 28px;
  padding: 0 13px;
  border-radius: 99px;
  background: var(--sig-info-bg);
  border: 1px solid var(--sig-info-border);
  color: var(--sig-info-fg);
  font-size: 12px;
  font-weight: 600;
  box-shadow: 0 6px 18px rgba(0, 0, 0, 0.32);
  display: inline-flex;
  align-items: center;
  gap: 5px;
  z-index: 4;
  transition: filter 0.12s ease;
}
.ask-new-reply-pill:hover { filter: brightness(1.12); }

.qa-msg {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 13px;
  line-height: 1.62;
}
.qa-msg-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 11.5px;
  color: var(--fg-muted);
}
.qa-who-wrap {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.qa-msg-badge {
  height: 17px;
  padding: 0 6px;
  font-size: 10.5px;
}
.qa-msg-refs {
  margin-top: 4px;
  padding-top: 6px;
  border-top: 1px solid var(--border-hairline);
}
.qa-msg.me .qa-who { color: var(--sig-info-fg); font-weight: 600; }
.qa-msg.bot .qa-who { color: var(--sig-ok-fg); font-weight: 600; }
.qa-msg-body {
  color: var(--fg-primary);
  background: var(--bg-panel);
  border: 1px solid var(--border-hairline);
  border-radius: 8px;
  padding: 9px 12px;
  white-space: pre-wrap;
  word-break: break-word;
}
.qa-msg.me .qa-msg-body {
  background: var(--sig-info-bg);
  border-color: var(--sig-info-border);
}
.qa-msg-body.md-body {
  white-space: normal;
  display: flex;
  flex-direction: column;
  gap: 7px;
}
.md-p {
  margin: 0;
  line-height: 1.64;
  word-break: break-word;
}
.md-h {
  font-weight: 600;
  color: var(--fg-primary);
  line-height: 1.4;
  margin-top: 3px;
}
.md-h1 { font-size: 15px; }
.md-h2 { font-size: 14px; }
.md-h3 { font-size: 13.5px; }
.md-h4 { font-size: 13px; color: var(--fg-secondary); }
.md-hr {
  border: 0;
  border-top: 1px solid var(--border-hairline);
  margin: 2px 0;
}
.md-quote {
  margin: 0;
  padding: 5px 10px;
  border-left: 3px solid var(--border-strong);
  background: var(--bg-hover);
  border-radius: 0 6px 6px 0;
  color: var(--fg-secondary);
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.md-list {
  margin: 0;
  padding-left: 18px;
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.md-list li {
  line-height: 1.58;
  word-break: break-word;
}
.md-pre {
  margin: 0;
  padding: 8px 10px;
  border-radius: 6px;
  background: var(--bg-code);
  border: 1px solid var(--border-hairline);
  overflow-x: auto;
  font-family: var(--mono);
  font-size: 12px;
  line-height: 1.5;
  white-space: pre;
}
.md-pre code {
  padding: 0;
  background: transparent;
  border-radius: 0;
  font-size: inherit;
}
.md-code {
  font-family: var(--mono);
  font-size: 0.9em;
  padding: 1px 5px;
  border-radius: 4px;
  background: var(--bg-code);
  border: 1px solid var(--border-hairline);
  color: var(--fg-primary);
}
.md-link {
  color: var(--sig-info-fg);
  text-decoration: underline;
  text-underline-offset: 2px;
}
.md-link:hover { filter: brightness(1.12); }
.qa-empty {
  font-size: 12.5px;
  color: var(--fg-muted);
  padding: 10px 4px;
  line-height: 1.6;
  text-align: center;
}

.composer-micro-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.composer-micro-left,
.composer-micro-right {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.composer-target-tag {
  font-size: 12px;
  font-weight: 600;
  color: var(--sig-info-fg);
}
.composer-target-tag.is-history {
  color: var(--sig-warn-fg);
}
.ask-input-row {
  display: flex;
  gap: 8px;
  align-items: flex-end;
  flex-shrink: 0;
}
.ask-textarea {
  flex: 1;
  min-height: 40px;
  max-height: 110px;
  padding: 8px 11px;
  border-radius: 8px;
  background: var(--bg-canvas);
  border: 1px solid var(--border-subtle);
  color: var(--fg-primary);
  font: inherit;
  font-size: 13px;
  line-height: 1.5;
  resize: vertical;
}
.ask-textarea:focus { outline: none; border-color: var(--sig-info-border); }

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
.slot-card {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 9px 11px;
  border-radius: var(--radius-sm);
  background: var(--bg-panel);
  border: 1px solid var(--border-hairline);
  font-size: 12px;
}
.slot-card-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}
.slot-node-name { font-weight: 600; color: var(--fg-primary); }
.slot-card-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  font-size: 11.5px;
  color: var(--fg-muted);
}
.slot-breakdown { color: var(--fg-secondary); }
.slot-badges { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.slot-bar-wrap { display: flex; align-items: center; gap: 8px; }
.slot-bar { width: 88px; height: 5px; border-radius: 99px; background: var(--calm-track); overflow: hidden; }
.slot-bar-fill { height: 100%; background: var(--calm-fill); border-radius: 99px; }
.slot-bar-fill.full { background: var(--sig-warn); }
.slot-bar-fill.overshoot { background: var(--sig-err); }
.slot-shared-list { display: flex; flex-direction: column; gap: 6px; }
.slot-shared-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 8px 11px;
  border-radius: var(--radius-sm);
  background: var(--bg-panel);
  border: 1px solid var(--border-hairline);
  font-size: 12px;
  flex-wrap: wrap;
}
.slot-shared-left { display: flex; align-items: center; gap: 7px; min-width: 0; flex: 1; }
.slot-shared-title {
  font-weight: 500;
  color: var(--fg-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.slot-shared-right {
  display: flex;
  align-items: center;
  gap: 8px;
  color: var(--fg-muted);
  font-size: 11.5px;
  flex-shrink: 0;
}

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

.tb-btn.has-alert {
  border-color: var(--sig-warn-border);
  background: var(--sig-warn-bg);
  color: var(--sig-warn-fg);
}
.modal-wide { width: min(780px, calc(100vw - 28px)); top: 7vh; }
.modal-wide .modal-body { max-height: 74vh; }
.modal-head-left { display: flex; align-items: center; gap: 10px; min-width: 0; }
.modal-proj-select { height: 26px; font-size: 12px; }

.meta-micro-row {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-wrap: wrap;
  margin-top: 3px;
}
.micro-tag {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  font-size: 10.5px;
  line-height: 1.2;
  padding: 2px 6px;
  border-radius: 5px;
  border: 1px solid var(--border-hairline);
  background: var(--bg-surface-2);
  color: var(--fg-muted);
}
.micro-tag.dep {
  border-color: var(--sig-warn-border);
  background: var(--sig-warn-bg);
  color: var(--sig-warn-fg);
}
.micro-tag.idle {
  border-color: var(--border-subtle);
  background: var(--bg-panel);
  color: var(--fg-secondary);
}
.micro-tag.run {
  border-color: var(--sig-info-border);
  background: var(--sig-info-bg);
  color: var(--sig-info-fg);
}
a.micro-tag,
a.micro-tag:hover {
  text-decoration: none;
}
.micro-tag.watch {
  white-space: nowrap;
  transition: border-color 0.12s ease, background 0.12s ease, filter 0.12s ease;
}
a.micro-tag.watch:hover {
  filter: brightness(1.06);
}
.micro-tag.watch.tone-info {
  border-color: var(--sig-info-border);
  background: var(--sig-info-bg);
  color: var(--sig-info-fg);
}
.micro-tag.watch.tone-ok {
  border-color: var(--sig-ok-border);
  background: var(--sig-ok-bg);
  color: var(--sig-ok-fg);
}
.micro-tag.watch.tone-warn {
  border-color: var(--sig-warn-border);
  background: var(--sig-warn-bg);
  color: var(--sig-warn-fg);
}
.micro-tag.watch.tone-err {
  border-color: var(--sig-err-border);
  background: var(--sig-err-bg);
  color: var(--sig-err-fg);
}
.micro-tag.watch.tone-calm {
  border-color: var(--border-subtle);
  background: var(--bg-panel);
  color: var(--fg-secondary);
}

.wait-subbar {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  padding: 7px 14px;
  background: var(--bg-panel);
  border-bottom: 1px solid var(--border-hairline);
}
.wait-sub-pill {
  height: 23px;
  padding: 0 9px;
  border-radius: 99px;
  border: 1px solid var(--border-subtle);
  background: transparent;
  color: var(--fg-muted);
  font-size: 11.5px;
  cursor: pointer;
  transition: all 0.12s ease;
}
.wait-sub-pill:hover { color: var(--fg-primary); border-color: var(--border-strong); }
.wait-sub-pill.active {
  background: var(--bg-active);
  color: var(--fg-primary);
  border-color: var(--border-strong);
  font-weight: 500;
}

.dep-chip-list {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
}
.dep-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: 100%;
  padding: 3px 9px;
  border-radius: 6px;
  border: 1px solid var(--border-subtle);
  background: var(--bg-panel);
  color: var(--fg-primary);
  font-size: 11.5px;
  cursor: pointer;
  transition: border-color 0.12s ease, background 0.12s ease;
}
.dep-chip:hover { border-color: var(--sig-info-border); background: var(--bg-hover); }
.dep-chip.satisfied { opacity: 0.78; border-style: dashed; }
a.dep-chip,
a.dep-chip:hover {
  text-decoration: none;
}
.watch-chip.tone-info { border-color: var(--sig-info-border); }
.watch-chip.tone-ok { border-color: var(--sig-ok-border); }
.watch-chip.tone-warn { border-color: var(--sig-warn-border); }
.watch-chip.tone-err {
  border-color: var(--sig-err-border);
  background: var(--sig-err-bg);
}
.watch-chip.tone-calm { border-color: var(--border-subtle); }
.watch-chip-ref {
  font-family: var(--mono);
  font-size: 11px;
  font-weight: 500;
  color: var(--fg-secondary);
  flex-shrink: 0;
}
.watch-chip.tone-info .dep-chip-tag { color: var(--sig-info-fg); }
.watch-chip.tone-ok .dep-chip-tag { color: var(--sig-ok-fg); }
.watch-chip.tone-warn .dep-chip-tag { color: var(--sig-warn-fg); }
.watch-chip.tone-err .dep-chip-tag { color: var(--sig-err-fg); }
.dep-chip-title {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 320px;
}
.dep-chip-tag {
  font-size: 10.5px;
  color: var(--fg-muted);
  flex-shrink: 0;
}

.rules-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.rules-toolbar-right {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.rules-search {
  width: 190px;
  height: 28px;
  padding: 0 9px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-subtle);
  background: var(--bg-canvas);
  color: var(--fg-primary);
  font-size: 12px;
}
.rules-search:focus { outline: none; border-color: var(--sig-info-border); }

.rule-editor {
  padding: 12px;
  border-radius: var(--radius-sm);
  background: var(--bg-panel);
  border: 1px solid var(--sig-info-border);
  display: flex;
  flex-direction: column;
  gap: 9px;
}
.rule-editor-grid {
  display: grid;
  grid-template-columns: minmax(160px, 1.4fr) minmax(120px, 1fr) minmax(130px, 1fr);
  gap: 8px;
}
.rule-list,
.triage-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.rule-card,
.triage-card {
  padding: 11px 13px;
  border-radius: var(--radius-sm);
  background: var(--bg-panel);
  border: 1px solid var(--border-hairline);
  display: flex;
  flex-direction: column;
  gap: 7px;
}
.rule-card.is-archived { opacity: 0.78; }
.rule-card-head,
.triage-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.rule-card-meta {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  min-width: 0;
}
.rule-key {
  font-family: var(--mono);
  font-size: 12.5px;
  font-weight: 600;
  color: var(--fg-primary);
}
.rule-card-body {
  font-size: 12.5px;
  line-height: 1.55;
  color: var(--fg-secondary);
  white-space: pre-wrap;
  word-break: break-word;
}
.rule-archive-inline {
  margin-top: 4px;
  padding-top: 8px;
  border-top: 1px dashed var(--border-subtle);
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.rule-archive-inline .fc-input { flex: 1; min-width: 180px; }

.triage-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--fg-primary);
}
.triage-labels {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-wrap: wrap;
}

.toast {
  position: fixed;
  top: 56px;
  left: 50%;
  padding: 8px 14px;
  border-radius: var(--radius-sm);
  background: var(--bg-elevated);
  border: 1px solid var(--border-strong);
  box-shadow: var(--shadow-modal);
  font-size: 12px;
  z-index: 140;
  opacity: 0;
  transform: translateX(-50%) translateY(-8px);
  pointer-events: none;
  transition: opacity 0.16s ease, transform 0.16s ease;
}
.toast.show { opacity: 1; transform: translateX(-50%) translateY(0); }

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
