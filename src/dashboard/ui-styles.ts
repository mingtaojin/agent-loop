export const dashboardCss = String.raw`:root,
[data-theme="dark"] {
  color-scheme: dark;
  --bg-canvas: #1b1a18;
  --bg-sidebar: #151412;
  --bg-surface: #23221f;
  --bg-elevated: #2c2a26;
  --bg-hover: rgba(255, 248, 235, 0.055);
  --bg-active: rgba(255, 248, 235, 0.105);
  --bg-code: #141311;

  --border-hairline: rgba(255, 248, 235, 0.10);
  --border-subtle: rgba(255, 248, 235, 0.17);
  --border-strong: rgba(255, 248, 235, 0.30);

  --fg-primary: #e8e4dc;
  --fg-secondary: #bab4a8;
  --fg-muted: #989286;
  --fg-faint: #7a756b;

  --cta-bg: #e8e4dc;
  --cta-fg: #1b1a18;
  --cta-hover: #f5f2ec;

  --sig-ok: #65cf92;
  --sig-warn: #ebb963;
  --sig-err: #f08078;
  --sig-info: #82b7f7;
  --sig-idle: #989286;

  --node-local-bg: rgba(255, 248, 235, 0.06);
  --node-local-border: rgba(255, 248, 235, 0.14);
  --node-local-fg: #bab4a8;
  --node-remote-bg: rgba(130, 183, 247, 0.14);
  --node-remote-border: rgba(130, 183, 247, 0.34);
  --node-remote-fg: #a6cdfa;

  --target-coord-bg: rgba(255, 248, 235, 0.065);
  --target-coord-border: rgba(255, 248, 235, 0.16);
  --target-coord-fg: #e8e4dc;
  --target-worker-bg: rgba(130, 183, 247, 0.14);
  --target-worker-border: rgba(130, 183, 247, 0.36);
  --target-worker-fg: #a6cdfa;

  --overlay: rgba(12, 11, 10, 0.62);
  --shadow-modal: 0 24px 64px rgba(0, 0, 0, 0.55);
}

[data-theme="graphite"] {
  color-scheme: dark;
  --bg-canvas: #1d2129;
  --bg-sidebar: #161920;
  --bg-surface: #252a34;
  --bg-elevated: #2e3441;
  --bg-hover: rgba(215, 226, 245, 0.055);
  --bg-active: rgba(215, 226, 245, 0.11);
  --bg-code: #14171d;

  --border-hairline: rgba(215, 226, 245, 0.11);
  --border-subtle: rgba(215, 226, 245, 0.18);
  --border-strong: rgba(215, 226, 245, 0.31);

  --fg-primary: #e4e9f1;
  --fg-secondary: #b6bfd0;
  --fg-muted: #959fb3;
  --fg-faint: #747e91;

  --cta-bg: #e4e9f1;
  --cta-fg: #161920;
  --cta-hover: #f3f6fb;

  --sig-ok: #5ed491;
  --sig-warn: #ecbc63;
  --sig-err: #f28179;
  --sig-info: #82b9ff;
  --sig-idle: #959fb3;

  --node-local-bg: rgba(215, 226, 245, 0.065);
  --node-local-border: rgba(215, 226, 245, 0.15);
  --node-local-fg: #b6bfd0;
  --node-remote-bg: rgba(130, 185, 255, 0.14);
  --node-remote-border: rgba(130, 185, 255, 0.36);
  --node-remote-fg: #a9ceff;

  --target-coord-bg: rgba(215, 226, 245, 0.07);
  --target-coord-border: rgba(215, 226, 245, 0.17);
  --target-coord-fg: #e4e9f1;
  --target-worker-bg: rgba(130, 185, 255, 0.14);
  --target-worker-border: rgba(130, 185, 255, 0.38);
  --target-worker-fg: #a9ceff;

  --overlay: rgba(10, 12, 18, 0.62);
  --shadow-modal: 0 24px 64px rgba(0, 0, 0, 0.55);
}

[data-theme="light"] {
  color-scheme: light;
  --bg-canvas: #ffffff;
  --bg-sidebar: #f7f8fa;
  --bg-surface: #f4f5f7;
  --bg-elevated: #ffffff;
  --bg-hover: rgba(15, 23, 42, 0.04);
  --bg-active: rgba(15, 23, 42, 0.075);
  --bg-code: #f1f3f6;

  --border-hairline: rgba(15, 23, 42, 0.08);
  --border-subtle: rgba(15, 23, 42, 0.13);
  --border-strong: rgba(15, 23, 42, 0.24);

  --fg-primary: #111318;
  --fg-secondary: #4b5563;
  --fg-muted: #7c8492;
  --fg-faint: #b0b7c3;

  --cta-bg: #111318;
  --cta-fg: #ffffff;
  --cta-hover: #262a33;

  --sig-ok: #15803d;
  --sig-warn: #b45309;
  --sig-err: #c53030;
  --sig-info: #2563eb;
  --sig-idle: #8c95a4;

  --node-local-bg: rgba(15, 23, 42, 0.045);
  --node-local-border: rgba(15, 23, 42, 0.13);
  --node-local-fg: #4b5563;
  --node-remote-bg: rgba(37, 99, 235, 0.09);
  --node-remote-border: rgba(37, 99, 235, 0.28);
  --node-remote-fg: #1d4ed8;

  --target-coord-bg: rgba(15, 23, 42, 0.05);
  --target-coord-border: rgba(15, 23, 42, 0.14);
  --target-coord-fg: #111318;
  --target-worker-bg: rgba(37, 99, 235, 0.09);
  --target-worker-border: rgba(37, 99, 235, 0.30);
  --target-worker-fg: #1d4ed8;

  --overlay: rgba(15, 23, 42, 0.28);
  --shadow-modal: 0 20px 56px rgba(15, 23, 42, 0.16);
}

:root {
  --sans: -apple-system, BlinkMacSystemFont, "Inter", "SF Pro Text", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
  --mono: "JetBrains Mono", "SF Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  --sp-1: 4px;
  --sp-2: 8px;
  --sp-3: 12px;
  --sp-4: 16px;
  --sp-5: 20px;
  --sp-6: 24px;
  --sp-8: 32px;
  --measure: 760px;
  --radius: 6px;
}

* { box-sizing: border-box; }
html, body { height: 100%; margin: 0; padding: 0; overflow: hidden; }
body {
  font-family: var(--sans);
  font-size: 13.5px;
  line-height: 1.6;
  color: var(--fg-primary);
  background: var(--bg-canvas);
  -webkit-font-smoothing: antialiased;
  -moz-osx-font-smoothing: grayscale;
}
button, input, textarea, select { font: inherit; color: inherit; }
button { cursor: pointer; border: 0; background: none; padding: 0; }
button:focus-visible, input:focus-visible, textarea:focus-visible, select:focus-visible, summary:focus-visible {
  outline: 1.5px solid var(--border-strong);
  outline-offset: 2px;
}
a { color: var(--sig-info); text-decoration: none; }
a:hover { text-decoration: underline; }
[hidden] { display: none !important; }
.mono { font-family: var(--mono); }
.tnum { font-variant-numeric: tabular-nums; }

::-webkit-scrollbar { width: 6px; height: 6px; }
::-webkit-scrollbar-track { background: transparent; }
::-webkit-scrollbar-thumb { background: var(--border-subtle); border-radius: 99px; }
::-webkit-scrollbar-thumb:hover { background: var(--border-strong); }

.shell {
  display: grid;
  grid-template-columns: 268px minmax(0, 1fr);
  height: 100vh;
  width: 100vw;
  overflow: hidden;
  transition: grid-template-columns 0.16s ease;
}
.shell.sidebar-hidden {
  grid-template-columns: 0px minmax(0, 1fr);
}

.sidebar {
  background: var(--bg-sidebar);
  border-right: 1px solid var(--border-hairline);
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  user-select: none;
}
.sb-top {
  height: 44px;
  padding: 0 var(--sp-3);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--sp-2);
  border-bottom: 1px solid var(--border-hairline);
  flex-shrink: 0;
}
.brand {
  display: inline-flex;
  align-items: center;
  gap: var(--sp-2);
  font-size: 13px;
  font-weight: 600;
  letter-spacing: -0.01em;
  color: var(--fg-primary);
  min-width: 0;
}
.brand-name {
  white-space: nowrap;
  flex-shrink: 0;
}
.brand-dot {
  width: 8px;
  height: 8px;
  border-radius: 2px;
  background: var(--fg-primary);
  flex-shrink: 0;
}
.brand-proj {
  color: var(--fg-muted);
  font-weight: 400;
  font-size: 12px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.proj-select {
  max-width: 108px;
  height: 24px;
  padding: 0 6px;
  border-radius: 4px;
  border: 1px solid var(--border-hairline);
  background: var(--bg-surface);
  color: var(--fg-secondary);
  font-size: 11.5px;
  cursor: pointer;
}
.proj-select:hover { border-color: var(--border-subtle); color: var(--fg-primary); }
.sb-top-actions {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
}
.icon-btn {
  height: 26px;
  min-width: 26px;
  padding: 0 6px;
  border-radius: 5px;
  color: var(--fg-muted);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 12px;
  transition: background 0.12s ease, color 0.12s ease;
}
.icon-btn:hover { background: var(--bg-hover); color: var(--fg-primary); }

.sb-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: var(--sp-2);
}

.nav-row {
  width: 100%;
  text-align: left;
  padding: 7px 9px;
  border-radius: var(--radius);
  display: flex;
  flex-direction: column;
  gap: 2px;
  transition: background 0.1s ease;
  margin-bottom: 1px;
  contain: layout style;
}
.nav-row:hover { background: var(--bg-hover); }
.nav-row.selected { background: var(--bg-active); }
.nav-row.selected-parent { background: var(--bg-hover); }
.nav-row-top {
  display: flex;
  align-items: center;
  flex-wrap: nowrap;
  gap: 8px;
  min-width: 0;
}
.nav-title {
  flex: 1;
  min-width: 0;
  font-size: 13px;
  font-weight: 500;
  color: var(--fg-secondary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.nav-row.selected .nav-title,
.nav-row.selected-parent .nav-title,
.nav-row.coord-entry .nav-title {
  color: var(--fg-primary);
}
.nav-row.coord-entry .nav-title { font-weight: 600; }

.node-badge {
  display: inline-block;
  font-family: var(--mono);
  font-size: 10px;
  line-height: 15px;
  height: 17px;
  padding: 0 5px;
  border-radius: 4px;
  border: 1px solid transparent;
  flex-shrink: 0;
  white-space: nowrap;
  max-width: 82px;
  overflow: hidden;
  text-overflow: ellipsis;
  vertical-align: middle;
}
.node-badge-local {
  background: var(--node-local-bg);
  border-color: var(--node-local-border);
  color: var(--node-local-fg);
}
.node-badge-remote {
  background: var(--node-remote-bg);
  border-color: var(--node-remote-border);
  color: var(--node-remote-fg);
}
.node-badge-sub {
  height: 16px;
  line-height: 14px;
  font-size: 9.5px;
  padding: 0 4px;
  max-width: 72px;
}

.nav-sublist {
  margin: 1px 0 4px 12px;
  padding-left: 8px;
  border-left: 1px solid var(--border-hairline);
  display: flex;
  flex-direction: column;
  gap: 1px;
}
.nav-subrow {
  display: flex;
  align-items: center;
  flex-wrap: nowrap;
  gap: 5px;
  width: 100%;
  text-align: left;
  padding: 4px 7px;
  border-radius: 5px;
  color: var(--fg-secondary);
  transition: background 0.1s ease, color 0.1s ease;
  contain: layout style;
}
.nav-subrow:hover { background: var(--bg-hover); color: var(--fg-primary); }
.nav-subrow.selected { background: var(--bg-active); color: var(--fg-primary); }
.nav-sub-title {
  flex: 1;
  min-width: 0;
  font-size: 11.5px;
  color: inherit;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.nav-subrow.selected .nav-sub-title { font-weight: 500; }
.nav-sub-status {
  font-family: var(--mono);
  font-size: 10.5px;
  color: var(--fg-muted);
  flex-shrink: 0;
  white-space: nowrap;
}
.nav-sub-status.nav-flag-warn { color: var(--sig-warn); font-weight: 500; }
.nav-sub-status.nav-flag-err { color: var(--sig-err); font-weight: 500; }
.nav-sub-status.nav-flag-ok { color: var(--sig-ok); }
.nav-sub-status.nav-flag-info { color: var(--sig-info); }

.nav-meta {
  padding-left: 14px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  font-family: var(--mono);
  font-size: 11px;
  color: var(--fg-muted);
}
.nav-meta-left {
  flex: 1;
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.nav-meta-right {
  flex-shrink: 0;
  white-space: nowrap;
}
.nav-flag-warn { color: var(--sig-warn); font-weight: 500; flex-shrink: 0; white-space: nowrap; }
.nav-flag-err { color: var(--sig-err); font-weight: 500; flex-shrink: 0; white-space: nowrap; }
.nav-flag-ok { color: var(--sig-ok); flex-shrink: 0; white-space: nowrap; }
.nav-flag-info { color: var(--sig-info); flex-shrink: 0; white-space: nowrap; }

.sb-divider {
  height: 1px;
  background: var(--border-hairline);
  margin: var(--sp-2) 6px;
}
.sb-section {
  padding: 8px 9px 4px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 11px;
  font-weight: 500;
  color: var(--fg-muted);
  letter-spacing: 0.02em;
}
.sb-section-toggle {
  width: 100%;
  padding: 8px 9px 4px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 11px;
  font-weight: 500;
  color: var(--fg-muted);
  letter-spacing: 0.02em;
  border-radius: 5px;
  transition: background 0.1s ease, color 0.1s ease;
}
.sb-section-toggle:hover { background: var(--bg-hover); color: var(--fg-secondary); }
.sb-empty {
  padding: 12px 9px;
  font-family: var(--mono);
  font-size: 11.5px;
  color: var(--fg-muted);
}

.sb-foot {
  height: 36px;
  padding: 0 var(--sp-3);
  border-top: 1px solid var(--border-hairline);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--sp-2);
  font-family: var(--mono);
  font-size: 10.5px;
  color: var(--fg-muted);
  flex-shrink: 0;
}
.sb-foot-left {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
}
.sb-foot-left span { overflow: hidden; text-overflow: ellipsis; }
.foot-sep { color: var(--fg-faint); flex-shrink: 0; }
.mode-badge {
  font-family: var(--mono);
  font-size: 10.5px;
  padding: 1px 6px;
  border-radius: 4px;
  border: 1px solid var(--border-hairline);
  color: var(--fg-muted);
  flex-shrink: 0;
}
.mode-badge.interactive { color: var(--sig-ok); border-color: var(--border-subtle); }
.mode-badge.readonly { color: var(--sig-warn); border-color: var(--border-subtle); }

.dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  flex-shrink: 0;
  display: inline-block;
}
.dot.running, .dot.green { background: var(--sig-ok); }
.dot.attention, .dot.amber { background: var(--sig-warn); }
.dot.failed { background: var(--sig-err); }
.dot.idle { background: var(--sig-idle); }
.dot.completed { background: var(--fg-faint); }
.dot.pulse {
  animation: soft-pulse 2s ease-in-out infinite;
}
@keyframes soft-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.35; }
}

.main {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  background: var(--bg-canvas);
  position: relative;
}

.topbar {
  height: 44px;
  padding: 0 var(--sp-4);
  border-bottom: 1px solid var(--border-hairline);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--sp-3);
  flex-shrink: 0;
}
.tb-left {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  min-width: 0;
}
.tb-code {
  font-family: var(--mono);
  font-size: 12px;
  color: var(--fg-muted);
  flex-shrink: 0;
}
.tb-slash { color: var(--fg-faint); flex-shrink: 0; }
.tb-title {
  font-size: 13.5px;
  font-weight: 600;
  color: var(--fg-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.tb-badge {
  font-family: var(--mono);
  font-size: 11px;
  color: var(--fg-muted);
  flex-shrink: 0;
  padding: 1px 6px;
  border-radius: 4px;
  border: 1px solid var(--border-hairline);
}
.tb-badge.attention { color: var(--sig-warn); }
.tb-badge.failed { color: var(--sig-err); }
.tb-badge.running { color: var(--sig-ok); }
.tb-right {
  display: flex;
  align-items: center;
  gap: var(--sp-1);
  flex-shrink: 0;
}
.tb-btn {
  height: 26px;
  padding: 0 8px;
  border-radius: 5px;
  font-size: 12px;
  color: var(--fg-secondary);
  display: inline-flex;
  align-items: center;
  gap: 6px;
  white-space: nowrap;
  transition: background 0.12s ease, color 0.12s ease;
}
.tb-btn:hover { background: var(--bg-hover); color: var(--fg-primary); }
.tb-btn.warn { color: var(--sig-warn); font-weight: 500; }
.tb-btn.err { color: var(--sig-err); font-weight: 500; }
.kbd {
  font-family: var(--mono);
  font-size: 10.5px;
  color: var(--fg-muted);
  border: 1px solid var(--border-subtle);
  border-radius: 4px;
  padding: 1px 5px;
  line-height: 1.3;
}

.scope-bar {
  height: 34px;
  padding: 0 var(--sp-4);
  border-bottom: 1px solid var(--border-hairline);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--sp-4);
  flex-shrink: 0;
}
.scope-tabs {
  display: flex;
  align-items: center;
  gap: var(--sp-1);
  overflow-x: auto;
  min-width: 0;
}
.scope-tab {
  height: 24px;
  padding: 0 9px;
  border-radius: 5px;
  font-size: 12px;
  color: var(--fg-muted);
  display: inline-flex;
  align-items: center;
  gap: 6px;
  white-space: nowrap;
  transition: background 0.1s ease, color 0.1s ease;
}
.scope-tab:hover { background: var(--bg-hover); color: var(--fg-secondary); }
.scope-tab.active {
  background: var(--bg-active);
  color: var(--fg-primary);
  font-weight: 500;
}
.scope-right {
  display: inline-flex;
  align-items: center;
  gap: var(--sp-3);
  font-family: var(--mono);
  font-size: 11px;
  color: var(--fg-muted);
  flex-shrink: 0;
  white-space: nowrap;
}
.follow-pill { color: var(--fg-muted); }
.follow-pill.following { color: var(--sig-ok); }
.follow-pill.paused { color: var(--sig-warn); }

.notice-bar {
  padding: 6px var(--sp-4);
  border-bottom: 1px solid var(--border-hairline);
  background: var(--bg-surface);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--sp-3);
  font-family: var(--mono);
  font-size: 11.5px;
  color: var(--sig-warn);
  flex-shrink: 0;
}

.stream-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overflow-anchor: none;
  contain: layout style;
  padding: var(--sp-6) var(--sp-6) var(--sp-8);
  position: relative;
}
.stream-col {
  max-width: var(--measure);
  margin: 0 auto;
  display: flex;
  flex-direction: column;
  gap: var(--sp-5);
  outline: none;
}
.stream-items-host,
.stream-gates-host {
  display: flex;
  flex-direction: column;
  gap: var(--sp-5);
}
.stream-gates-host:empty { display: none; }
.history-banner {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 10px;
  padding: 4px 0;
}
.history-load-btn {
  height: 28px;
  padding: 0 12px;
  border-radius: 999px;
  border: 1px solid var(--border-subtle);
  background: var(--bg-surface);
  color: var(--fg-secondary);
  font-family: var(--mono);
  font-size: 11.5px;
  transition: border-color 0.12s ease, color 0.12s ease, background 0.12s ease;
}
.history-load-btn:hover:not(:disabled) {
  border-color: var(--border-strong);
  color: var(--fg-primary);
  background: var(--bg-hover);
}
.history-load-btn:disabled { opacity: 0.6; cursor: default; }
.history-end-note {
  font-family: var(--mono);
  font-size: 11px;
  color: var(--fg-faint);
}

.empty-stage {
  padding: var(--sp-8) 0;
  color: var(--fg-muted);
  font-family: var(--mono);
  font-size: 12.5px;
  line-height: 1.7;
}

.coord-index {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  padding-bottom: var(--sp-4);
  border-bottom: 1px solid var(--border-hairline);
}
.coord-index-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 9px;
  border-radius: 5px;
  border: 1px solid var(--border-hairline);
  background: var(--bg-surface);
  font-size: 12px;
  color: var(--fg-secondary);
  transition: border-color 0.12s ease, color 0.12s ease;
}
.coord-index-pill:hover { border-color: var(--border-strong); color: var(--fg-primary); }
.coord-pill-flag { font-family: var(--mono); font-size: 11px; color: var(--sig-warn); }

.source-block {
  padding-bottom: var(--sp-4);
  border-bottom: 1px solid var(--border-hairline);
}
.source-meta {
  font-family: var(--mono);
  font-size: 11.5px;
  color: var(--fg-muted);
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--sp-2);
  margin-bottom: 6px;
}
.source-body {
  font-size: 13.5px;
  color: var(--fg-secondary);
  line-height: 1.65;
  white-space: pre-wrap;
  word-break: break-word;
}

.prompt-block {
  padding: 10px 14px;
  border-radius: var(--radius);
  background: var(--bg-surface);
  border-left: 2px solid var(--border-strong);
  display: flex;
  flex-direction: column;
  gap: 4px;
  contain: layout style;
}
.prompt-attachments {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 2px;
}
.prompt-att-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 1px 7px;
  border-radius: 4px;
  border: 1px solid var(--border-hairline);
  background: var(--bg-canvas);
  font-family: var(--mono);
  font-size: 11px;
  color: var(--fg-secondary);
}
.prompt-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--sp-2);
  font-family: var(--mono);
  font-size: 11px;
  color: var(--fg-muted);
}
.prompt-caret {
  color: var(--fg-primary);
  font-weight: 700;
  margin-right: 6px;
}
.prompt-target {
  display: inline-flex;
  align-items: center;
  margin-left: 6px;
  padding: 0 6px;
  height: 17px;
  border-radius: 4px;
  border: 1px solid var(--target-worker-border);
  background: var(--target-worker-bg);
  color: var(--target-worker-fg);
  font-family: var(--mono);
  font-size: 10.5px;
  font-weight: 500;
  white-space: nowrap;
}
.prompt-text {
  font-size: 13.5px;
  color: var(--fg-primary);
  white-space: pre-wrap;
  word-break: break-word;
}
.prompt-delivery {
  font-family: var(--mono);
  font-size: 11px;
  color: var(--fg-muted);
  margin-top: 2px;
}
.prompt-delivery.queued { color: var(--sig-warn); }
.prompt-delivery.err { color: var(--sig-err); }

.turn-block {
  display: flex;
  flex-direction: column;
  gap: var(--sp-2);
  contain: layout style;
}
.turn-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--sp-2);
  font-family: var(--mono);
  font-size: 11.5px;
  color: var(--fg-muted);
}
.turn-actor {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  color: var(--fg-secondary);
  font-weight: 500;
  min-width: 0;
}
.turn-actor strong { color: var(--fg-primary); font-weight: 600; font-family: var(--sans); font-size: 12.5px; }
.turn-model { color: var(--fg-muted); font-size: 11px; }

.narrative {
  font-size: 14px;
  line-height: 1.68;
  color: var(--fg-primary);
  white-space: pre-wrap;
  word-break: break-word;
}
.narrative code,
.collab-text code,
.group-report-text code,
.gate-prompt code {
  font-family: var(--mono);
  font-size: 12.5px;
  background: var(--bg-surface);
  border: 1px solid var(--border-hairline);
  padding: 1px 5px;
  border-radius: 4px;
}
.narrative strong,
.collab-text strong,
.group-report-text strong,
.gate-prompt strong {
  font-weight: 600;
  color: var(--fg-primary);
}
.cursor-blink {
  display: inline-block;
  width: 7px;
  height: 14px;
  background: var(--fg-secondary);
  vertical-align: -2px;
  margin-left: 2px;
  animation: blink 1s steps(2, start) infinite;
}
@keyframes blink { to { visibility: hidden; } }

.tool-group {
  margin: 2px 0;
  border-radius: 5px;
  border: 1px solid var(--border-hairline);
  background: var(--bg-surface);
}
.tool-group-sum {
  list-style: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 5px 9px;
  border-radius: 5px;
  cursor: pointer;
  font-family: var(--mono);
  font-size: 11.5px;
  color: var(--fg-secondary);
  transition: background 0.1s ease, color 0.1s ease;
}
.tool-group-sum::-webkit-details-marker { display: none; }
.tool-group-sum:hover { background: var(--bg-hover); color: var(--fg-primary); }
.tool-group-left {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
}
.tool-group-caret {
  display: inline-block;
  width: 10px;
  text-align: center;
  color: var(--fg-muted);
  font-size: 10px;
  flex-shrink: 0;
  transition: transform 0.12s ease;
}
.tool-group[open] > .tool-group-sum .tool-group-caret { transform: rotate(90deg); }
.tool-sum-label {
  color: var(--fg-secondary);
  font-weight: 500;
  white-space: nowrap;
  flex-shrink: 0;
}
.tool-group-preview {
  color: var(--fg-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.tool-stack {
  margin: 0 6px 6px 14px;
  padding-left: 10px;
  border-left: 1px solid var(--border-hairline);
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.tool-item { border-radius: 5px; }
.tool-item summary {
  list-style: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 3px 6px;
  border-radius: 5px;
  cursor: pointer;
  font-family: var(--mono);
  font-size: 12px;
  color: var(--fg-secondary);
  transition: background 0.1s ease;
}
.tool-item summary::-webkit-details-marker { display: none; }
.tool-item summary:hover { background: var(--bg-hover); }
.tool-left {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.tool-glyph {
  width: 12px;
  text-align: center;
  flex-shrink: 0;
  font-size: 11px;
}
.tool-glyph.ok { color: var(--sig-ok); }
.tool-glyph.run { color: var(--sig-warn); animation: soft-pulse 1.1s infinite; }
.tool-glyph.err { color: var(--sig-err); }
.tool-verb {
  color: var(--fg-primary);
  font-weight: 500;
  white-space: nowrap;
  flex-shrink: 0;
}
.tool-arg {
  color: var(--fg-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.tool-dur {
  color: var(--fg-faint);
  font-size: 11px;
  flex-shrink: 0;
}
.tool-output {
  margin: 4px 0 6px 20px;
  padding: 8px 11px;
  border-radius: 5px;
  background: var(--bg-code);
  border: 1px solid var(--border-hairline);
  font-family: var(--mono);
  font-size: 11.5px;
  line-height: 1.55;
  color: var(--fg-secondary);
  white-space: pre-wrap;
  word-break: break-word;
  overflow-x: auto;
  max-height: 200px;
  overflow-y: auto;
}

.collab-block {
  padding: 8px 14px;
  border-left: 2px solid var(--sig-info);
  background: var(--bg-surface);
  border-radius: 0 var(--radius) var(--radius) 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
  contain: layout style;
}
.collab-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--sp-2);
  font-family: var(--mono);
  font-size: 11.5px;
  color: var(--fg-muted);
}
.collab-route {
  color: var(--sig-info);
  font-weight: 500;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.collab-head .tnum { flex-shrink: 0; white-space: nowrap; }
.collab-text {
  font-size: 13.5px;
  color: var(--fg-primary);
  line-height: 1.62;
  white-space: pre-wrap;
  word-break: break-word;
}

.group-report-block {
  padding: 10px 14px;
  border: 1px solid var(--border-hairline);
  border-left: 2px solid var(--sig-ok);
  background: var(--bg-surface);
  border-radius: 0 var(--radius) var(--radius) 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
  contain: layout style;
}
.group-report-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--sp-2);
  font-family: var(--mono);
  font-size: 11.5px;
  color: var(--fg-muted);
}
.group-report-badge {
  color: var(--sig-ok);
  font-weight: 500;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.group-report-head .tnum { flex-shrink: 0; white-space: nowrap; }
.group-report-text {
  font-size: 13.5px;
  color: var(--fg-primary);
  line-height: 1.65;
  white-space: pre-wrap;
  word-break: break-word;
}

.phase-line {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: var(--sp-3);
  padding: 4px 0;
  border-top: 1px dashed var(--border-hairline);
  font-family: var(--mono);
  font-size: 11.5px;
  color: var(--fg-muted);
  contain: layout style;
}
.phase-line.warn { color: var(--sig-warn); }
.phase-line.err { color: var(--sig-err); }
.phase-main { min-width: 0; word-break: break-word; }
.phase-time { flex-shrink: 0; color: var(--fg-faint); }

.gate-block {
  background: var(--bg-surface);
  border: 1px solid var(--border-subtle);
  border-left: 2px solid var(--sig-warn);
  border-radius: var(--radius);
  padding: 14px 16px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.gate-block.kind-barrier { border-left-color: var(--sig-err); }
.gate-block.kind-business { border-left-color: var(--sig-info); }
.gate-block.kind-decision { border-left-color: var(--sig-warn); }
.gate-block.resolved {
  border-left-color: var(--sig-ok);
  border-color: var(--border-hairline);
  background: transparent;
  padding: 10px 14px;
}
.gate-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--sp-2);
  font-family: var(--mono);
  font-size: 11.5px;
}
.gate-head-right {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}
.gate-link-btn {
  font-family: var(--mono);
  font-size: 11px;
  color: var(--sig-info);
  padding: 1px 6px;
  border-radius: 4px;
  border: 1px solid var(--border-hairline);
  background: var(--bg-canvas);
  transition: border-color 0.12s ease, color 0.12s ease;
}
.gate-link-btn:hover { border-color: var(--border-strong); color: var(--fg-primary); }
.gate-label { font-weight: 600; color: var(--sig-warn); }
.gate-block.kind-barrier .gate-label { color: var(--sig-err); }
.gate-block.kind-business .gate-label { color: var(--sig-info); }
.gate-block.resolved .gate-label { color: var(--sig-ok); }
.gate-fence { color: var(--fg-muted); font-size: 11px; }

.gate-prompt {
  font-size: 13.5px;
  color: var(--fg-primary);
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-word;
}
.gate-opts {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.gate-opt {
  width: 100%;
  text-align: left;
  padding: 9px 11px;
  border-radius: 5px;
  border: 1px solid var(--border-hairline);
  background: var(--bg-canvas);
  display: flex;
  align-items: flex-start;
  gap: 9px;
  transition: border-color 0.12s ease, background 0.12s ease;
}
.gate-opt:hover { border-color: var(--border-subtle); background: var(--bg-hover); }
.gate-opt.selected {
  border-color: var(--border-strong);
  background: var(--bg-active);
}
.gate-opt-custom { border-style: dashed; }
.gate-opt-custom.selected { border-style: solid; }
.gate-opt:disabled { opacity: 0.55; cursor: not-allowed; }
.gate-radio {
  font-family: var(--mono);
  font-size: 12.5px;
  line-height: 1.5;
  color: var(--fg-muted);
  flex-shrink: 0;
}
.gate-opt.selected .gate-radio { color: var(--fg-primary); }
.gate-opt-body {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.gate-opt-head {
  display: flex;
  align-items: center;
  gap: 7px;
  flex-wrap: wrap;
}
.gate-opt-title {
  font-size: 13px;
  font-weight: 500;
  color: var(--fg-primary);
}
.gate-opt-rec {
  font-family: var(--mono);
  font-size: 10.5px;
  color: var(--sig-ok);
  border: 1px solid var(--border-subtle);
  border-radius: 4px;
  padding: 0 5px;
  line-height: 1.5;
}
.gate-opt-desc {
  font-size: 12px;
  color: var(--fg-secondary);
  line-height: 1.5;
  white-space: pre-wrap;
  word-break: break-word;
}
.gate-note {
  width: 100%;
  padding: 7px 10px;
  border-radius: 5px;
  border: 1px solid var(--border-hairline);
  background: var(--bg-canvas);
  font-size: 12.5px;
  color: var(--fg-primary);
}
.gate-note:focus { border-color: var(--border-strong); outline: none; }
.gate-note::placeholder { color: var(--fg-muted); }

.gate-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--sp-3);
  flex-wrap: wrap;
}
.gate-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.btn-cta {
  height: 30px;
  padding: 0 13px;
  border-radius: 5px;
  background: var(--cta-bg);
  color: var(--cta-fg);
  font-size: 12.5px;
  font-weight: 600;
  transition: background 0.12s ease;
}
.btn-cta:hover { background: var(--cta-hover); }
.btn-cta:disabled { opacity: 0.35; cursor: not-allowed; }
.btn-ghost {
  height: 30px;
  padding: 0 11px;
  border-radius: 5px;
  border: 1px solid var(--border-subtle);
  color: var(--fg-secondary);
  font-size: 12.5px;
  transition: background 0.12s ease, color 0.12s ease;
}
.btn-ghost:hover { background: var(--bg-hover); color: var(--fg-primary); }
.btn-ghost.danger:hover { border-color: var(--sig-err); color: var(--sig-err); }
.btn-ghost:disabled { opacity: 0.35; cursor: not-allowed; }
.gate-hint {
  font-family: var(--mono);
  font-size: 11px;
  color: var(--fg-muted);
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.gate-receipt {
  font-family: var(--mono);
  font-size: 12px;
  color: var(--fg-secondary);
}

.jump-btn {
  position: absolute;
  bottom: 92px;
  left: 50%;
  transform: translateX(-50%);
  height: 28px;
  padding: 0 12px;
  border-radius: 999px;
  background: var(--bg-elevated);
  border: 1px solid var(--border-subtle);
  color: var(--fg-primary);
  font-family: var(--mono);
  font-size: 11.5px;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  box-shadow: var(--shadow-modal);
  z-index: 20;
}
.jump-btn:hover { border-color: var(--border-strong); }
.jump-count { color: var(--sig-warn); font-weight: 600; }

.composer-area {
  border-top: 1px solid var(--border-hairline);
  padding: 10px var(--sp-6) 14px;
  background: var(--bg-canvas);
  flex-shrink: 0;
}
.composer-col {
  max-width: var(--measure);
  margin: 0 auto;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.composer-target-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--sp-2);
  min-width: 0;
  padding: 0 2px;
}
.composer-target-left {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex: 1;
}
.composer-target-pill {
  display: inline-flex;
  align-items: center;
  height: 21px;
  padding: 0 8px;
  border-radius: 999px;
  border: 1px solid var(--target-coord-border);
  background: var(--target-coord-bg);
  color: var(--target-coord-fg);
  font-family: var(--mono);
  font-size: 11px;
  font-weight: 500;
  white-space: nowrap;
  flex-shrink: 0;
  max-width: 240px;
  overflow: hidden;
  text-overflow: ellipsis;
}
.composer-target-pill.mode-coordinator {
  background: var(--target-coord-bg);
  border-color: var(--target-coord-border);
  color: var(--target-coord-fg);
}
.composer-target-pill.mode-worker {
  background: var(--target-worker-bg);
  border-color: var(--target-worker-border);
  color: var(--target-worker-fg);
}
.composer-scope-hint {
  font-family: var(--mono);
  font-size: 11px;
  color: var(--fg-muted);
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.composer-switch-btn {
  font-family: var(--mono);
  font-size: 11px;
  color: var(--fg-secondary);
  padding: 2px 8px;
  border-radius: 4px;
  border: 1px solid var(--border-subtle);
  background: var(--bg-surface);
  white-space: nowrap;
  flex-shrink: 0;
  transition: border-color 0.12s ease, color 0.12s ease, background 0.12s ease;
}
.composer-switch-btn:hover {
  border-color: var(--border-strong);
  color: var(--fg-primary);
  background: var(--bg-hover);
}
.composer-box {
  display: flex;
  align-items: flex-end;
  gap: 8px;
  background: var(--bg-surface);
  border: 1px solid var(--border-subtle);
  border-radius: 8px;
  padding: 8px 8px 8px 12px;
  transition: border-color 0.14s ease;
}
.composer-box:focus-within { border-color: var(--border-strong); }
.composer-box.mode-worker { border-color: var(--target-worker-border); }
.composer-box.mode-worker:focus-within { border-color: var(--target-worker-fg); }
.composer-box.has-error,
.composer-box.has-error:focus-within,
.composer-box.mode-worker.has-error,
.composer-box.mode-worker.has-error:focus-within { border-color: var(--sig-err); }
.composer-feedback {
  font-size: 12px;
  line-height: 1.45;
  padding: 0 2px;
  color: var(--fg-secondary);
}
.composer-feedback.is-error { color: var(--sig-err); }
.composer-prompt-glyph {
  font-family: var(--mono);
  font-size: 14px;
  color: var(--fg-muted);
  line-height: 24px;
  user-select: none;
}
.composer-input {
  flex: 1;
  border: 0;
  background: transparent;
  resize: none;
  min-height: 24px;
  max-height: 120px;
  font-size: 13.5px;
  line-height: 1.55;
  color: var(--fg-primary);
  outline: none;
  padding: 1px 0;
}
.composer-input::placeholder { color: var(--fg-muted); }
.composer-input:disabled { opacity: 0.5; cursor: not-allowed; }
.composer-send {
  height: 28px;
  padding: 0 11px;
  border-radius: 5px;
  background: var(--cta-bg);
  color: var(--cta-fg);
  font-size: 12px;
  font-weight: 600;
  flex-shrink: 0;
}
.composer-send:hover { background: var(--cta-hover); }
.composer-send:disabled { opacity: 0.35; cursor: not-allowed; }
.composer-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--sp-3);
  font-family: var(--mono);
  font-size: 11px;
  color: var(--fg-muted);
  padding: 0 2px;
}
.composer-meta-note {
  min-width: 0;
  flex: 1;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  color: var(--fg-muted);
}
.composer-meta-note.is-warn {
  color: var(--sig-warn);
  font-weight: 500;
}
.composer-opts {
  display: inline-flex;
  align-items: center;
  gap: 12px;
  flex-shrink: 0;
}
.opt-toggle {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  cursor: pointer;
  color: var(--fg-muted);
}
.opt-toggle:hover { color: var(--fg-secondary); }
.opt-toggle.is-disabled {
  opacity: 0.55;
  cursor: not-allowed;
}
.opt-toggle.is-disabled:hover { color: var(--fg-muted); }
.opt-toggle input { accent-color: var(--fg-primary); margin: 0; }
.opt-toggle input:disabled { cursor: not-allowed; }
.mode-cycle {
  font-family: var(--mono);
  font-size: 11px;
  color: var(--fg-muted);
  padding: 1px 6px;
  border-radius: 4px;
  border: 1px solid transparent;
  transition: color 0.12s ease, border-color 0.12s ease;
}
.mode-cycle:hover { color: var(--fg-primary); border-color: var(--border-hairline); }
.mode-cycle.active {
  color: var(--sig-warn);
  border-color: var(--sig-warn);
  font-weight: 500;
}

.mask {
  position: fixed;
  inset: 0;
  background: var(--overlay);
  z-index: 60;
}
.inspector {
  position: fixed;
  top: 0;
  right: 0;
  bottom: 0;
  width: 420px;
  max-width: 92vw;
  background: var(--bg-sidebar);
  border-left: 1px solid var(--border-hairline);
  z-index: 70;
  display: flex;
  flex-direction: column;
}
.ins-head {
  height: 44px;
  padding: 0 var(--sp-4);
  border-bottom: 1px solid var(--border-hairline);
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 13px;
  font-weight: 600;
  flex-shrink: 0;
}
.ins-body {
  flex: 1;
  overflow-y: auto;
  padding: var(--sp-4);
  display: flex;
  flex-direction: column;
  gap: var(--sp-5);
}
.ins-section {
  display: flex;
  flex-direction: column;
  gap: var(--sp-2);
}
.ins-sec-title {
  font-family: var(--mono);
  font-size: 11px;
  color: var(--fg-muted);
  text-transform: uppercase;
  letter-spacing: 0.04em;
}
.ins-note {
  font-family: var(--mono);
  font-size: 11px;
  color: var(--fg-muted);
  margin: 0;
}
.ins-dl {
  margin: 0;
  display: grid;
  grid-template-columns: 100px minmax(0, 1fr);
  gap: 6px 12px;
  font-size: 12px;
  padding-bottom: var(--sp-3);
  border-bottom: 1px solid var(--border-hairline);
}
.ins-dl dt { color: var(--fg-muted); }
.ins-dl dd { margin: 0; color: var(--fg-primary); font-family: var(--mono); font-size: 11.5px; word-break: break-all; }
.audit-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: var(--sp-2);
}
.audit-cell {
  padding: 10px 12px;
  border-radius: var(--radius);
  border: 1px solid var(--border-hairline);
  background: var(--bg-surface);
}
.audit-num { font-family: var(--mono); font-size: 18px; font-weight: 600; color: var(--fg-primary); }
.audit-num.err { color: var(--sig-err); }
.audit-lbl { font-size: 11px; color: var(--fg-muted); margin-top: 2px; }
.audit-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.audit-item {
  padding: 8px 10px;
  border-radius: 5px;
  background: var(--bg-surface);
  border: 1px solid var(--border-hairline);
  font-family: var(--mono);
  font-size: 11px;
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.audit-item-head {
  display: flex;
  justify-content: space-between;
  gap: 8px;
  color: var(--fg-muted);
}
.audit-item-body {
  color: var(--fg-secondary);
  word-break: break-word;
}
.ins-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.diag-item {
  padding: 8px 10px;
  border-radius: 5px;
  background: var(--bg-code);
  border: 1px solid var(--border-hairline);
  border-left: 2px solid var(--sig-err);
  font-family: var(--mono);
  font-size: 11px;
  color: var(--fg-secondary);
  white-space: pre-wrap;
  word-break: break-word;
}

.cmdk-modal {
  position: fixed;
  top: 14vh;
  left: 50%;
  transform: translateX(-50%);
  width: 560px;
  max-width: 92vw;
  background: var(--bg-elevated);
  border: 1px solid var(--border-subtle);
  border-radius: 10px;
  box-shadow: var(--shadow-modal);
  z-index: 80;
  overflow: hidden;
  display: flex;
  flex-direction: column;
}
.cmdk-input-wrap {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 12px 14px;
  border-bottom: 1px solid var(--border-hairline);
}
.cmdk-caret { color: var(--fg-muted); }
.cmdk-input {
  flex: 1;
  border: 0;
  background: transparent;
  font-size: 14px;
  color: var(--fg-primary);
  outline: none;
}
.cmdk-input::placeholder { color: var(--fg-muted); }
.cmdk-list {
  max-height: 360px;
  overflow-y: auto;
  padding: 6px;
}
.cmdk-group {
  padding: 6px 8px 4px;
  font-family: var(--mono);
  font-size: 10.5px;
  color: var(--fg-muted);
  text-transform: uppercase;
  letter-spacing: 0.04em;
}
.cmdk-item {
  width: 100%;
  text-align: left;
  padding: 8px 10px;
  border-radius: 6px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  font-size: 13px;
  color: var(--fg-secondary);
}
.cmdk-item:hover,
.cmdk-item.active {
  background: var(--bg-active);
  color: var(--fg-primary);
}
.cmdk-item-left { display: inline-flex; align-items: center; gap: 9px; min-width: 0; }
.cmdk-item-title { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.cmdk-item-sub { font-family: var(--mono); font-size: 11px; color: var(--fg-muted); flex-shrink: 0; }
.cmdk-empty {
  padding: 18px;
  text-align: center;
  color: var(--fg-muted);
  font-family: var(--mono);
  font-size: 12px;
}

.toast {
  position: fixed;
  bottom: 20px;
  right: 20px;
  padding: 8px 13px;
  border-radius: 6px;
  background: var(--bg-elevated);
  border: 1px solid var(--border-subtle);
  color: var(--fg-primary);
  font-family: var(--mono);
  font-size: 12px;
  box-shadow: var(--shadow-modal);
  opacity: 0;
  transform: translateY(6px);
  pointer-events: none;
  transition: all 0.16s ease;
  z-index: 95;
}
.toast.show { opacity: 1; transform: translateY(0); }

@media (max-width: 860px) {
  .shell { grid-template-columns: 0px minmax(0, 1fr); }
  .shell.sidebar-open-mobile { grid-template-columns: 268px minmax(0, 1fr); }
  .stream-scroll { padding: var(--sp-4) var(--sp-3) var(--sp-6); }
  .composer-area { padding: 8px var(--sp-3) 12px; }
  .scope-right { display: none; }
}
`;
