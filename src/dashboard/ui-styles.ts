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

  --stall-warn-bg: rgba(235, 185, 99, 0.14);
  --stall-warn-border: rgba(235, 185, 99, 0.36);
  --stall-warn-fg: #f3ca7d;
  --stall-hard-bg: rgba(240, 128, 120, 0.16);
  --stall-hard-border: rgba(240, 128, 120, 0.42);
  --stall-hard-fg: #f79d96;

  --todo-bg: rgba(255, 248, 235, 0.035);
  --todo-border: rgba(255, 248, 235, 0.12);
  --todo-step-active-bg: rgba(130, 183, 247, 0.11);
  --todo-step-active-border: rgba(130, 183, 247, 0.30);
  --todo-progress-track: rgba(255, 248, 235, 0.12);
  --todo-progress-fill: #82b7f7;
  --todo-badge-bg: rgba(130, 183, 247, 0.12);
  --todo-badge-border: rgba(130, 183, 247, 0.30);
  --todo-badge-fg: #a6cdfa;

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

  --stall-warn-bg: rgba(236, 188, 99, 0.14);
  --stall-warn-border: rgba(236, 188, 99, 0.38);
  --stall-warn-fg: #f4cd80;
  --stall-hard-bg: rgba(242, 129, 121, 0.16);
  --stall-hard-border: rgba(242, 129, 121, 0.44);
  --stall-hard-fg: #f89e97;

  --todo-bg: rgba(215, 226, 245, 0.04);
  --todo-border: rgba(215, 226, 245, 0.13);
  --todo-step-active-bg: rgba(130, 185, 255, 0.12);
  --todo-step-active-border: rgba(130, 185, 255, 0.32);
  --todo-progress-track: rgba(215, 226, 245, 0.13);
  --todo-progress-fill: #82b9ff;
  --todo-badge-bg: rgba(130, 185, 255, 0.13);
  --todo-badge-border: rgba(130, 185, 255, 0.32);
  --todo-badge-fg: #a9ceff;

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

  --stall-warn-bg: rgba(180, 83, 9, 0.10);
  --stall-warn-border: rgba(180, 83, 9, 0.30);
  --stall-warn-fg: #9a4508;
  --stall-hard-bg: rgba(197, 48, 48, 0.10);
  --stall-hard-border: rgba(197, 48, 48, 0.34);
  --stall-hard-fg: #b42323;

  --todo-bg: #f8f9fb;
  --todo-border: rgba(15, 23, 42, 0.11);
  --todo-step-active-bg: rgba(37, 99, 235, 0.08);
  --todo-step-active-border: rgba(37, 99, 235, 0.25);
  --todo-progress-track: rgba(15, 23, 42, 0.10);
  --todo-progress-fill: #2563eb;
  --todo-badge-bg: rgba(37, 99, 235, 0.08);
  --todo-badge-border: rgba(37, 99, 235, 0.24);
  --todo-badge-fg: #1d4ed8;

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
  --sb-width: 380px;
  --stream-pad-x: 32px;
  --measure: 100%;
  --radius: 8px;
}

* { box-sizing: border-box; }
html, body { height: 100%; margin: 0; padding: 0; overflow: hidden; }
body {
  font-family: var(--sans);
  font-size: 16px;
  line-height: 1.7;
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
  grid-template-columns: var(--sb-width) minmax(0, 1fr);
  height: 100vh;
  width: 100vw;
  overflow: hidden;
  transition: grid-template-columns 0.16s ease;
}
.shell.sidebar-hidden {
  grid-template-columns: 0px minmax(0, 1fr);
}
.shell.resizing {
  transition: none;
  user-select: none;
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
  position: relative;
}
.sb-resizer {
  position: absolute;
  top: 0;
  right: -3px;
  bottom: 0;
  width: 6px;
  cursor: col-resize;
  z-index: 30;
  background: transparent;
  transition: background 0.14s ease;
}
.sb-resizer:hover,
.sb-resizer.dragging {
  background: var(--sig-info);
  opacity: 0.55;
}
.shell.sidebar-hidden .sb-resizer {
  display: none;
}
.sb-top {
  height: 52px;
  padding: 0 16px;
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
  font-size: 15.5px;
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
  width: 9px;
  height: 9px;
  border-radius: 2px;
  background: var(--fg-primary);
  flex-shrink: 0;
}
.brand-proj {
  color: var(--fg-muted);
  font-weight: 400;
  font-size: 13.5px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.proj-select {
  max-width: 140px;
  height: 30px;
  padding: 0 9px;
  border-radius: 6px;
  border: 1px solid var(--border-hairline);
  background: var(--bg-surface);
  color: var(--fg-secondary);
  font-size: 13.5px;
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
  height: 32px;
  min-width: 32px;
  padding: 0 8px;
  border-radius: 6px;
  color: var(--fg-muted);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 14px;
  transition: background 0.12s ease, color 0.12s ease;
}
.icon-btn:hover { background: var(--bg-hover); color: var(--fg-primary); }

.sb-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 12px 12px 16px;
}

.nav-row {
  width: 100%;
  text-align: left;
  padding: 10px 12px;
  border-radius: var(--radius);
  border: 1px solid transparent;
  display: flex;
  flex-direction: column;
  gap: 5px;
  transition: background 0.1s ease, border-color 0.1s ease;
  margin-bottom: 3px;
  contain: layout style;
}
.nav-row:hover {
  background: var(--bg-hover);
  border-color: var(--border-hairline);
}
.nav-row.selected {
  background: var(--bg-active);
  border-color: var(--border-subtle);
  box-shadow: inset 3px 0 0 var(--sig-info);
}
.nav-row-top {
  display: flex;
  align-items: flex-start;
  flex-wrap: nowrap;
  gap: 9px;
  min-width: 0;
}
.nav-row-top .dot {
  margin-top: 7px;
}
.nav-row-top .node-badge {
  margin-top: 2px;
}
.nav-title {
  flex: 1;
  min-width: 0;
  font-size: 15.5px;
  line-height: 1.44;
  font-weight: 500;
  color: var(--fg-primary);
  opacity: 0.88;
  white-space: normal;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  text-overflow: ellipsis;
}
.nav-row.selected .nav-title,
.nav-row:hover .nav-title,
.nav-row.coord-entry .nav-title {
  color: var(--fg-primary);
  opacity: 1;
}
.nav-row.coord-entry .nav-title { font-weight: 600; }

.node-badge {
  display: inline-block;
  font-family: var(--mono);
  font-size: 12px;
  line-height: 19px;
  height: 21px;
  padding: 0 7px;
  border-radius: 5px;
  border: 1px solid transparent;
  flex-shrink: 0;
  white-space: nowrap;
  max-width: 96px;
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
  height: 19px;
  line-height: 17px;
  font-size: 11.5px;
  padding: 0 5px;
  max-width: 82px;
}

.nav-meta {
  padding-left: 16px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: nowrap;
  gap: 8px;
  font-family: var(--mono);
  font-size: 13px;
  color: var(--fg-muted);
}
.nav-meta-left {
  flex: 1;
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.nav-meta-right-group {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex-shrink: 0;
  white-space: nowrap;
}
.nav-plan-badge {
  font-family: var(--mono);
  font-size: 11.5px;
  line-height: 17px;
  padding: 0 5px;
  border-radius: 4px;
  background: var(--todo-badge-bg);
  border: 1px solid var(--todo-badge-border);
  color: var(--todo-badge-fg);
  flex-shrink: 0;
  white-space: nowrap;
}
.nav-plan-badge.stalled {
  background: var(--stall-warn-bg);
  border-color: var(--stall-warn-border);
  color: var(--stall-warn-fg);
}
.nav-plan-badge.stalled-hard {
  background: var(--stall-hard-bg);
  border-color: var(--stall-hard-border);
  color: var(--stall-hard-fg);
}
.nav-meta-right {
  flex-shrink: 0;
  white-space: nowrap;
}
.nav-flag-warn { color: var(--sig-warn); font-weight: 500; flex-shrink: 0; white-space: nowrap; }
.nav-flag-err { color: var(--sig-err); font-weight: 500; flex-shrink: 0; white-space: nowrap; }
.nav-flag-ok { color: var(--sig-ok); flex-shrink: 0; white-space: nowrap; }
.nav-flag-info { color: var(--sig-info); flex-shrink: 0; white-space: nowrap; }
.nav-flag-stall {
  background: var(--stall-warn-bg);
  border: 1px solid var(--stall-warn-border);
  color: var(--stall-warn-fg);
  font-size: 12px;
  font-weight: 500;
  line-height: 18px;
  padding: 0 6px;
  border-radius: 5px;
  flex-shrink: 0;
  white-space: nowrap;
}
.nav-flag-stall-hard {
  background: var(--stall-hard-bg);
  border: 1px solid var(--stall-hard-border);
  color: var(--stall-hard-fg);
  font-size: 12px;
  font-weight: 500;
  line-height: 18px;
  padding: 0 6px;
  border-radius: 5px;
  flex-shrink: 0;
  white-space: nowrap;
}

.sb-divider {
  height: 1px;
  background: var(--border-hairline);
  margin: var(--sp-2) 6px;
}
.sb-section {
  padding: 12px 10px 6px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 13px;
  font-weight: 600;
  color: var(--fg-muted);
  letter-spacing: 0.02em;
}
.sb-section-toggle {
  width: 100%;
  padding: 12px 10px 6px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 13px;
  font-weight: 600;
  color: var(--fg-muted);
  letter-spacing: 0.02em;
  border-radius: 6px;
  transition: background 0.1s ease, color 0.1s ease;
}
.sb-section-toggle:hover { background: var(--bg-hover); color: var(--fg-secondary); }
.sb-empty {
  padding: 14px 10px;
  font-family: var(--mono);
  font-size: 13.5px;
  color: var(--fg-muted);
}

.sb-foot {
  height: 42px;
  padding: 0 14px;
  border-top: 1px solid var(--border-hairline);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--sp-2);
  font-family: var(--mono);
  font-size: 12.5px;
  color: var(--fg-muted);
  flex-shrink: 0;
}
.sb-foot-left {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
}
.sb-foot-left span { overflow: hidden; text-overflow: ellipsis; }
.foot-sep { color: var(--fg-faint); flex-shrink: 0; }
.mode-badge {
  font-family: var(--mono);
  font-size: 12px;
  padding: 2px 7px;
  border-radius: 5px;
  border: 1px solid var(--border-hairline);
  color: var(--fg-muted);
  flex-shrink: 0;
}
.mode-badge.interactive { color: var(--sig-ok); border-color: var(--border-subtle); }
.mode-badge.readonly { color: var(--sig-warn); border-color: var(--border-subtle); }

.dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  flex-shrink: 0;
  display: inline-block;
}
.dot.running, .dot.green { background: var(--sig-ok); }
.dot.attention, .dot.amber { background: var(--sig-warn); }
.dot.failed { background: var(--sig-err); }
.dot.idle { background: var(--sig-idle); }
.dot.completed { background: var(--fg-faint); }
.dot.stalled { background: var(--stall-warn-fg); }
.dot.stalled-hard { background: var(--stall-hard-fg); }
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
  height: 52px;
  padding: 0 var(--stream-pad-x);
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
  font-size: 14px;
  color: var(--fg-muted);
  flex-shrink: 0;
}
.tb-slash { color: var(--fg-faint); flex-shrink: 0; }
.tb-title {
  font-size: 16.5px;
  font-weight: 600;
  color: var(--fg-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.tb-badge {
  font-family: var(--mono);
  font-size: 13px;
  color: var(--fg-muted);
  flex-shrink: 0;
  padding: 2px 8px;
  border-radius: 5px;
  border: 1px solid var(--border-hairline);
}
.tb-badge.attention { color: var(--sig-warn); }
.tb-badge.failed { color: var(--sig-err); }
.tb-badge.running { color: var(--sig-ok); }
.tb-badge.stalled {
  background: var(--stall-warn-bg);
  border-color: var(--stall-warn-border);
  color: var(--stall-warn-fg);
}
.tb-badge.stalled-hard {
  background: var(--stall-hard-bg);
  border-color: var(--stall-hard-border);
  color: var(--stall-hard-fg);
}
.tb-right {
  display: flex;
  align-items: center;
  gap: var(--sp-1);
  flex-shrink: 0;
}
.tb-btn {
  height: 32px;
  padding: 0 11px;
  border-radius: 6px;
  font-size: 14px;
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
  font-size: 12px;
  color: var(--fg-muted);
  border: 1px solid var(--border-subtle);
  border-radius: 4px;
  padding: 2px 6px;
  line-height: 1.3;
}

.scope-bar {
  height: 44px;
  padding: 0 var(--stream-pad-x);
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
  gap: 6px;
  overflow-x: auto;
  min-width: 0;
}
.scope-tab {
  height: 30px;
  padding: 0 12px;
  border-radius: 6px;
  font-size: 14px;
  color: var(--fg-muted);
  display: inline-flex;
  align-items: center;
  gap: 7px;
  white-space: nowrap;
  transition: background 0.1s ease, color 0.1s ease;
}
.scope-tab:hover { background: var(--bg-hover); color: var(--fg-secondary); }
.scope-tab.active {
  background: var(--bg-active);
  color: var(--fg-primary);
  font-weight: 500;
}
.scope-tab-meta {
  font-family: var(--mono);
  font-size: 12px;
  color: var(--fg-muted);
  flex-shrink: 0;
  white-space: nowrap;
}
.scope-tab-stall {
  font-family: var(--mono);
  font-size: 11.5px;
  line-height: 17px;
  padding: 0 5px;
  border-radius: 4px;
  background: var(--stall-warn-bg);
  border: 1px solid var(--stall-warn-border);
  color: var(--stall-warn-fg);
  flex-shrink: 0;
  white-space: nowrap;
}
.scope-tab-stall.hard {
  background: var(--stall-hard-bg);
  border-color: var(--stall-hard-border);
  color: var(--stall-hard-fg);
}
.scope-right {
  display: inline-flex;
  align-items: center;
  gap: var(--sp-3);
  font-family: var(--mono);
  font-size: 13px;
  color: var(--fg-muted);
  flex-shrink: 0;
  white-space: nowrap;
}
.follow-pill { color: var(--fg-muted); }
.follow-pill.following { color: var(--sig-ok); }
.follow-pill.paused { color: var(--sig-warn); }

.notice-bar {
  padding: 8px var(--stream-pad-x);
  border-bottom: 1px solid var(--border-hairline);
  background: var(--bg-surface);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--sp-3);
  font-family: var(--mono);
  font-size: 13.5px;
  color: var(--sig-warn);
  flex-shrink: 0;
}

.todo-dock {
  flex-shrink: 0;
  padding: 8px var(--stream-pad-x);
  border-bottom: 1px solid var(--border-hairline);
  background: var(--bg-canvas);
}
.todo-card {
  width: 100%;
  max-width: var(--measure);
  margin: 0 auto;
  border-radius: var(--radius);
  border: 1px solid var(--todo-border);
  background: var(--todo-bg);
  overflow: hidden;
}
.todo-card.is-stalled {
  border-color: var(--stall-warn-border);
  background: var(--stall-warn-bg);
}
.todo-card.is-stalled-hard {
  border-color: var(--stall-hard-border);
  background: var(--stall-hard-bg);
}
.todo-card.is-done {
  border-color: var(--border-hairline);
}
.todo-head {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 7px 12px;
  text-align: left;
  transition: background 0.12s ease;
}
.todo-head:hover {
  background: var(--bg-hover);
}
.todo-head-left {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex: 1;
}
.todo-head-right {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}
.todo-title {
  font-size: 13.5px;
  font-weight: 600;
  color: var(--fg-primary);
  white-space: nowrap;
  flex-shrink: 0;
}
.todo-owner-tag {
  font-family: var(--mono);
  font-size: 12px;
  line-height: 18px;
  padding: 0 6px;
  border-radius: 4px;
  border: 1px solid var(--border-hairline);
  background: var(--bg-surface);
  color: var(--fg-secondary);
  max-width: 150px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  flex-shrink: 0;
}
.todo-count {
  font-family: var(--mono);
  font-size: 12.5px;
  font-weight: 600;
  color: var(--todo-badge-fg);
  background: var(--todo-badge-bg);
  border: 1px solid var(--todo-badge-border);
  border-radius: 4px;
  padding: 0 6px;
  line-height: 18px;
  flex-shrink: 0;
}
.todo-card.is-stalled .todo-count {
  background: var(--stall-warn-bg);
  border-color: var(--stall-warn-border);
  color: var(--stall-warn-fg);
}
.todo-card.is-stalled-hard .todo-count {
  background: var(--stall-hard-bg);
  border-color: var(--stall-hard-border);
  color: var(--stall-hard-fg);
}
.todo-card.is-done .todo-count {
  color: var(--sig-ok);
  border-color: var(--border-subtle);
  background: var(--bg-surface);
}
.todo-progress {
  width: 68px;
  height: 6px;
  flex-shrink: 0;
  border: 0;
  border-radius: 999px;
  overflow: hidden;
  appearance: none;
  -webkit-appearance: none;
  background: var(--todo-progress-track);
}
.todo-progress::-webkit-progress-bar {
  background: var(--todo-progress-track);
  border-radius: 999px;
}
.todo-progress::-webkit-progress-value {
  background: var(--todo-progress-fill);
  border-radius: 999px;
  transition: width 0.18s ease;
}
.todo-progress::-moz-progress-bar {
  background: var(--todo-progress-fill);
  border-radius: 999px;
}
.todo-card.is-stalled .todo-progress::-webkit-progress-value {
  background: var(--stall-warn-fg);
}
.todo-card.is-stalled .todo-progress::-moz-progress-bar {
  background: var(--stall-warn-fg);
}
.todo-card.is-stalled-hard .todo-progress::-webkit-progress-value {
  background: var(--stall-hard-fg);
}
.todo-card.is-stalled-hard .todo-progress::-moz-progress-bar {
  background: var(--stall-hard-fg);
}
.todo-card.is-done .todo-progress::-webkit-progress-value {
  background: var(--sig-ok);
}
.todo-card.is-done .todo-progress::-moz-progress-bar {
  background: var(--sig-ok);
}
.todo-active-summary {
  font-size: 13.5px;
  color: var(--fg-secondary);
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.todo-active-elapsed {
  font-family: var(--mono);
  font-size: 12.5px;
  color: var(--fg-muted);
  margin-left: 6px;
  white-space: nowrap;
}
.todo-stall-pill {
  font-family: var(--mono);
  font-size: 12px;
  font-weight: 500;
  line-height: 18px;
  padding: 0 7px;
  border-radius: 5px;
  background: var(--stall-warn-bg);
  border: 1px solid var(--stall-warn-border);
  color: var(--stall-warn-fg);
  white-space: nowrap;
  flex-shrink: 0;
}
.todo-stall-pill.hard {
  background: var(--stall-hard-bg);
  border-color: var(--stall-hard-border);
  color: var(--stall-hard-fg);
}
.todo-chevron {
  font-family: var(--mono);
  font-size: 12.5px;
  color: var(--fg-muted);
  width: 14px;
  text-align: center;
  flex-shrink: 0;
}
.todo-list {
  margin: 0;
  padding: 6px 10px 8px;
  list-style: none;
  border-top: 1px solid var(--border-hairline);
  max-height: 220px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.todo-step {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 10px;
  padding: 4px 8px;
  border-radius: 6px;
  border: 1px solid transparent;
  font-size: 13.5px;
  line-height: 1.5;
  color: var(--fg-secondary);
}
.todo-step.status-done {
  color: var(--fg-muted);
}
.todo-step.status-in_progress {
  background: var(--todo-step-active-bg);
  border-color: var(--todo-step-active-border);
  color: var(--fg-primary);
  font-weight: 500;
}
.todo-step.status-pending {
  color: var(--fg-secondary);
}
.todo-step.status-skipped {
  color: var(--fg-faint);
}
.todo-step.status-failed {
  color: var(--sig-err);
}
.todo-step.todo-step-stalled {
  background: var(--stall-warn-bg);
  border-color: var(--stall-warn-border);
  color: var(--fg-primary);
}
.todo-step.todo-step-stalled-hard {
  background: var(--stall-hard-bg);
  border-color: var(--stall-hard-border);
  color: var(--fg-primary);
}
.todo-step-icon {
  font-family: var(--mono);
  font-size: 12.5px;
  width: 14px;
  text-align: center;
  flex-shrink: 0;
}
.todo-step.status-done .todo-step-icon { color: var(--sig-ok); }
.todo-step.status-in_progress .todo-step-icon { color: var(--todo-progress-fill); }
.todo-step.status-pending .todo-step-icon { color: var(--fg-faint); }
.todo-step.status-skipped .todo-step-icon { color: var(--fg-faint); }
.todo-step.status-failed .todo-step-icon { color: var(--sig-err); }
.todo-step.todo-step-stalled .todo-step-icon { color: var(--stall-warn-fg); }
.todo-step.todo-step-stalled-hard .todo-step-icon { color: var(--stall-hard-fg); }
.todo-step-title {
  flex: 1;
  min-width: 0;
  word-break: break-word;
}
.todo-step.status-skipped .todo-step-title {
  text-decoration: line-through;
}
.todo-step-meta {
  font-family: var(--mono);
  font-size: 12px;
  color: var(--fg-muted);
  white-space: nowrap;
  flex-shrink: 0;
}
.todo-step.todo-step-stalled .todo-step-meta {
  color: var(--stall-warn-fg);
  font-weight: 500;
}
.todo-step.todo-step-stalled-hard .todo-step-meta {
  color: var(--stall-hard-fg);
  font-weight: 500;
}

.stream-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overflow-anchor: none;
  contain: layout style;
  padding: 20px var(--stream-pad-x) 28px;
  position: relative;
}
.stream-col {
  width: 100%;
  max-width: var(--measure);
  margin: 0 auto;
  display: flex;
  flex-direction: column;
  gap: 18px;
  outline: none;
}
.stream-items-host,
.stream-gates-host {
  display: flex;
  flex-direction: column;
  gap: 18px;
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
  height: 34px;
  padding: 0 16px;
  border-radius: 999px;
  border: 1px solid var(--border-subtle);
  background: var(--bg-surface);
  color: var(--fg-secondary);
  font-family: var(--mono);
  font-size: 13.5px;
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
  font-size: 13px;
  color: var(--fg-faint);
}

.empty-stage {
  padding: var(--sp-8) 0;
  color: var(--fg-muted);
  font-family: var(--mono);
  font-size: 14.5px;
  line-height: 1.75;
}

.coord-index {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  padding-bottom: var(--sp-4);
  border-bottom: 1px solid var(--border-hairline);
}
.coord-index-pill {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 7px 12px;
  border-radius: 7px;
  border: 1px solid var(--border-hairline);
  background: var(--bg-surface);
  font-size: 14px;
  color: var(--fg-secondary);
  transition: border-color 0.12s ease, color 0.12s ease;
}
.coord-index-pill:hover { border-color: var(--border-strong); color: var(--fg-primary); }
.coord-pill-flag { font-family: var(--mono); font-size: 13px; color: var(--sig-warn); }

.source-block {
  padding: 10px 16px;
  border: 1px solid var(--border-hairline);
  border-radius: var(--radius);
  background: var(--bg-surface);
}
.source-meta {
  font-family: var(--mono);
  font-size: 13.5px;
  color: var(--fg-muted);
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: var(--sp-2);
  margin-bottom: 6px;
}
.source-meta:last-child {
  margin-bottom: 0;
}
.source-body {
  font-size: 16px;
  color: var(--fg-secondary);
  line-height: 1.7;
  white-space: pre-wrap;
  word-break: break-word;
}

.prompt-block {
  padding: 14px 18px;
  border-radius: var(--radius);
  background: var(--bg-surface);
  border: 1px solid var(--border-hairline);
  border-left: 3px solid var(--border-strong);
  display: flex;
  flex-direction: column;
  gap: 6px;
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
  gap: 5px;
  padding: 2px 8px;
  border-radius: 5px;
  border: 1px solid var(--border-hairline);
  background: var(--bg-canvas);
  font-family: var(--mono);
  font-size: 13px;
  color: var(--fg-secondary);
}
.prompt-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--sp-2);
  font-family: var(--mono);
  font-size: 13px;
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
  padding: 0 7px;
  height: 22px;
  border-radius: 5px;
  border: 1px solid var(--target-worker-border);
  background: var(--target-worker-bg);
  color: var(--target-worker-fg);
  font-family: var(--mono);
  font-size: 12.5px;
  font-weight: 500;
  white-space: nowrap;
}
.prompt-text {
  font-size: 16px;
  line-height: 1.7;
  color: var(--fg-primary);
  white-space: pre-wrap;
  word-break: break-word;
}
.prompt-delivery {
  font-family: var(--mono);
  font-size: 13px;
  color: var(--fg-muted);
  margin-top: 2px;
}
.prompt-delivery.queued { color: var(--sig-warn); }
.prompt-delivery.err { color: var(--sig-err); }

.turn-block {
  padding: 14px 18px;
  border: 1px solid var(--border-hairline);
  border-radius: var(--radius);
  background: rgba(255, 255, 255, 0.015);
  display: flex;
  flex-direction: column;
  gap: 10px;
  contain: layout style;
}
[data-theme="light"] .turn-block {
  background: #fafbfc;
}
.turn-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--sp-2);
  font-family: var(--mono);
  font-size: 13.5px;
  color: var(--fg-muted);
}
.turn-actor {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  color: var(--fg-secondary);
  font-weight: 500;
  min-width: 0;
}
.turn-actor strong { color: var(--fg-primary); font-weight: 600; font-family: var(--sans); font-size: 15.5px; }
.turn-model { color: var(--fg-muted); font-size: 13px; }

.narrative {
  font-size: 16.5px;
  line-height: 1.76;
  color: var(--fg-primary);
  white-space: pre-wrap;
  word-break: break-word;
}
.narrative code,
.collab-text code,
.group-report-text code,
.gate-prompt code {
  font-family: var(--mono);
  font-size: 14px;
  background: var(--bg-surface);
  border: 1px solid var(--border-hairline);
  padding: 2px 6px;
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
  width: 8px;
  height: 17px;
  background: var(--fg-secondary);
  vertical-align: -2px;
  margin-left: 2px;
  animation: blink 1s steps(2, start) infinite;
}
@keyframes blink { to { visibility: hidden; } }

.tool-group {
  margin: 2px 0;
  border-radius: 6px;
  border: 1px solid var(--border-hairline);
  background: var(--bg-surface);
}
.tool-group-sum {
  list-style: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 8px 12px;
  border-radius: 6px;
  cursor: pointer;
  font-family: var(--mono);
  font-size: 13.5px;
  color: var(--fg-secondary);
  transition: background 0.1s ease, color 0.1s ease;
}
.tool-group-sum::-webkit-details-marker { display: none; }
.tool-group-sum:hover { background: var(--bg-hover); color: var(--fg-primary); }
.tool-group-left {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.tool-group-caret {
  display: inline-block;
  width: 12px;
  text-align: center;
  color: var(--fg-muted);
  font-size: 11.5px;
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
  margin: 0 8px 8px 16px;
  padding-left: 12px;
  border-left: 1px solid var(--border-hairline);
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.tool-item { border-radius: 6px; }
.tool-item summary {
  list-style: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 6px 8px;
  border-radius: 6px;
  cursor: pointer;
  font-family: var(--mono);
  font-size: 13.5px;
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
  width: 14px;
  text-align: center;
  flex-shrink: 0;
  font-size: 13px;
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
  font-size: 12.5px;
  flex-shrink: 0;
}
.tool-output {
  margin: 5px 0 8px 22px;
  padding: 10px 14px;
  border-radius: 6px;
  background: var(--bg-code);
  border: 1px solid var(--border-hairline);
  font-family: var(--mono);
  font-size: 13.5px;
  line-height: 1.62;
  color: var(--fg-secondary);
  white-space: pre-wrap;
  word-break: break-word;
  overflow-x: auto;
  max-height: 280px;
  overflow-y: auto;
}

.collab-block {
  padding: 14px 18px;
  border: 1px solid var(--border-hairline);
  border-left: 3px solid var(--sig-info);
  background: var(--bg-surface);
  border-radius: var(--radius);
  display: flex;
  flex-direction: column;
  gap: 8px;
  contain: layout style;
}
.collab-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--sp-2);
  font-family: var(--mono);
  font-size: 13.5px;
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
  font-size: 16px;
  color: var(--fg-primary);
  line-height: 1.7;
  white-space: pre-wrap;
  word-break: break-word;
}

.group-report-block {
  padding: 14px 18px;
  border: 1px solid var(--border-hairline);
  border-left: 3px solid var(--sig-ok);
  background: var(--bg-surface);
  border-radius: var(--radius);
  display: flex;
  flex-direction: column;
  gap: 8px;
  contain: layout style;
}
.group-report-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--sp-2);
  font-family: var(--mono);
  font-size: 13.5px;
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
  font-size: 16px;
  color: var(--fg-primary);
  line-height: 1.7;
  white-space: pre-wrap;
  word-break: break-word;
}

.phase-line {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: var(--sp-3);
  padding: 6px 4px;
  border-bottom: 1px dashed var(--border-hairline);
  font-family: var(--mono);
  font-size: 13.5px;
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
  border-left: 3px solid var(--sig-warn);
  border-radius: var(--radius);
  padding: 16px 20px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.gate-block.kind-barrier { border-left-color: var(--sig-err); }
.gate-block.kind-business { border-left-color: var(--sig-info); }
.gate-block.kind-decision { border-left-color: var(--sig-warn); }
.gate-block.resolved {
  border-left-color: var(--sig-ok);
  border-color: var(--border-hairline);
  background: transparent;
  padding: 12px 16px;
}
.gate-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--sp-2);
  font-family: var(--mono);
  font-size: 13.5px;
}
.gate-head-right {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}
.gate-link-btn {
  font-family: var(--mono);
  font-size: 12.5px;
  color: var(--sig-info);
  padding: 2px 8px;
  border-radius: 5px;
  border: 1px solid var(--border-hairline);
  background: var(--bg-canvas);
  transition: border-color 0.12s ease, color 0.12s ease;
}
.gate-link-btn:hover { border-color: var(--border-strong); color: var(--fg-primary); }
.gate-label { font-weight: 600; color: var(--sig-warn); }
.gate-block.kind-barrier .gate-label { color: var(--sig-err); }
.gate-block.kind-business .gate-label { color: var(--sig-info); }
.gate-block.resolved .gate-label { color: var(--sig-ok); }
.gate-fence { color: var(--fg-muted); font-size: 13px; }

.gate-prompt {
  font-size: 16px;
  color: var(--fg-primary);
  line-height: 1.68;
  white-space: pre-wrap;
  word-break: break-word;
}
.gate-opts {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.gate-opt {
  width: 100%;
  text-align: left;
  padding: 12px 14px;
  border-radius: 6px;
  border: 1px solid var(--border-hairline);
  background: var(--bg-canvas);
  display: flex;
  align-items: flex-start;
  gap: 10px;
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
  font-size: 14.5px;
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
  gap: 3px;
}
.gate-opt-head {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.gate-opt-title {
  font-size: 15.5px;
  font-weight: 500;
  color: var(--fg-primary);
}
.gate-opt-rec {
  font-family: var(--mono);
  font-size: 12px;
  color: var(--sig-ok);
  border: 1px solid var(--border-subtle);
  border-radius: 4px;
  padding: 1px 6px;
  line-height: 1.4;
}
.gate-opt-desc {
  font-size: 14.5px;
  color: var(--fg-secondary);
  line-height: 1.58;
  white-space: pre-wrap;
  word-break: break-word;
}
.gate-note {
  width: 100%;
  padding: 10px 12px;
  border-radius: 6px;
  border: 1px solid var(--border-hairline);
  background: var(--bg-canvas);
  font-size: 14.5px;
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
.gate-actions { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.btn-cta {
  height: 36px;
  padding: 0 16px;
  border-radius: 6px;
  background: var(--cta-bg);
  color: var(--cta-fg);
  font-size: 14px;
  font-weight: 600;
  transition: background 0.12s ease;
}
.btn-cta:hover { background: var(--cta-hover); }
.btn-cta:disabled { opacity: 0.35; cursor: not-allowed; }
.btn-ghost {
  height: 36px;
  padding: 0 14px;
  border-radius: 6px;
  border: 1px solid var(--border-subtle);
  color: var(--fg-secondary);
  font-size: 14px;
  transition: background 0.12s ease, color 0.12s ease;
}
.btn-ghost:hover { background: var(--bg-hover); color: var(--fg-primary); }
.btn-ghost.danger:hover { border-color: var(--sig-err); color: var(--sig-err); }
.btn-ghost:disabled { opacity: 0.35; cursor: not-allowed; }
.gate-hint {
  font-family: var(--mono);
  font-size: 13px;
  color: var(--fg-muted);
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.gate-receipt {
  font-family: var(--mono);
  font-size: 14px;
  color: var(--fg-secondary);
}

.jump-btn {
  position: absolute;
  bottom: 124px;
  left: 50%;
  transform: translateX(-50%);
  height: 34px;
  padding: 0 15px;
  border-radius: 999px;
  background: var(--bg-elevated);
  border: 1px solid var(--border-subtle);
  color: var(--fg-primary);
  font-family: var(--mono);
  font-size: 13.5px;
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
  padding: 12px var(--stream-pad-x) 16px;
  background: var(--bg-canvas);
  flex-shrink: 0;
}
.composer-col {
  width: 100%;
  max-width: var(--measure);
  margin: 0 auto;
  display: flex;
  flex-direction: column;
  gap: 8px;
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
  height: 25px;
  padding: 0 10px;
  border-radius: 999px;
  border: 1px solid var(--target-coord-border);
  background: var(--target-coord-bg);
  color: var(--target-coord-fg);
  font-family: var(--mono);
  font-size: 13px;
  font-weight: 500;
  white-space: nowrap;
  flex-shrink: 0;
  max-width: 280px;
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
  font-size: 13px;
  color: var(--fg-muted);
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.composer-switch-btn {
  font-family: var(--mono);
  font-size: 13px;
  color: var(--fg-secondary);
  padding: 3px 10px;
  border-radius: 5px;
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
  gap: 10px;
  background: var(--bg-surface);
  border: 1px solid var(--border-subtle);
  border-radius: 10px;
  padding: 10px 10px 10px 14px;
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
  font-size: 13.5px;
  line-height: 1.5;
  padding: 0 2px;
  color: var(--fg-secondary);
}
.composer-feedback.is-error { color: var(--sig-err); }
.composer-prompt-glyph {
  font-family: var(--mono);
  font-size: 17px;
  color: var(--fg-muted);
  line-height: 28px;
  user-select: none;
}
.composer-input {
  flex: 1;
  border: 0;
  background: transparent;
  resize: none;
  min-height: 28px;
  max-height: 150px;
  font-size: 16px;
  line-height: 1.65;
  color: var(--fg-primary);
  outline: none;
  padding: 1px 0;
}
.composer-input::placeholder { color: var(--fg-muted); }
.composer-input:disabled { opacity: 0.5; cursor: not-allowed; }
.composer-send {
  height: 34px;
  padding: 0 16px;
  border-radius: 6px;
  background: var(--cta-bg);
  color: var(--cta-fg);
  font-size: 14px;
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
  font-size: 13px;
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
  gap: 14px;
  flex-shrink: 0;
}
.opt-toggle {
  display: inline-flex;
  align-items: center;
  gap: 6px;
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
  font-size: 13px;
  color: var(--fg-muted);
  padding: 2px 7px;
  border-radius: 5px;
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
  width: 480px;
  max-width: 92vw;
  background: var(--bg-sidebar);
  border-left: 1px solid var(--border-hairline);
  z-index: 70;
  display: flex;
  flex-direction: column;
}
.ins-head {
  height: 52px;
  padding: 0 var(--sp-4);
  border-bottom: 1px solid var(--border-hairline);
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 16px;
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
  font-size: 13px;
  color: var(--fg-muted);
  text-transform: uppercase;
  letter-spacing: 0.04em;
}
.ins-note {
  font-family: var(--mono);
  font-size: 13px;
  color: var(--fg-muted);
  margin: 0;
}
.ins-dl {
  margin: 0;
  display: grid;
  grid-template-columns: 118px minmax(0, 1fr);
  gap: 8px 12px;
  font-size: 14px;
  padding-bottom: var(--sp-3);
  border-bottom: 1px solid var(--border-hairline);
}
.ins-dl dt { color: var(--fg-muted); }
.ins-dl dd { margin: 0; color: var(--fg-primary); font-family: var(--mono); font-size: 13.5px; word-break: break-all; }
.audit-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: var(--sp-2);
}
.audit-cell {
  padding: 12px 14px;
  border-radius: var(--radius);
  border: 1px solid var(--border-hairline);
  background: var(--bg-surface);
}
.audit-num { font-family: var(--mono); font-size: 22px; font-weight: 600; color: var(--fg-primary); }
.audit-num.err { color: var(--sig-err); }
.audit-lbl { font-size: 13px; color: var(--fg-muted); margin-top: 3px; }
.audit-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.audit-item {
  padding: 10px 12px;
  border-radius: 6px;
  background: var(--bg-surface);
  border: 1px solid var(--border-hairline);
  font-family: var(--mono);
  font-size: 13px;
  display: flex;
  flex-direction: column;
  gap: 4px;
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
.ins-stall-card {
  padding: 12px 14px;
  border-radius: var(--radius);
  background: var(--stall-warn-bg);
  border: 1px solid var(--stall-warn-border);
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.ins-stall-card.hard {
  background: var(--stall-hard-bg);
  border-color: var(--stall-hard-border);
}
.ins-stall-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-family: var(--mono);
  font-size: 13px;
  font-weight: 600;
  color: var(--stall-warn-fg);
}
.ins-stall-card.hard .ins-stall-head {
  color: var(--stall-hard-fg);
}
.ins-stall-detail {
  font-family: var(--mono);
  font-size: 12.5px;
  line-height: 1.55;
  color: var(--fg-primary);
  word-break: break-word;
}
.diag-item {
  padding: 10px 12px;
  border-radius: 6px;
  background: var(--bg-code);
  border: 1px solid var(--border-hairline);
  border-left: 3px solid var(--sig-err);
  font-family: var(--mono);
  font-size: 13px;
  color: var(--fg-secondary);
  white-space: pre-wrap;
  word-break: break-word;
}

.cmdk-modal {
  position: fixed;
  top: 14vh;
  left: 50%;
  transform: translateX(-50%);
  width: 640px;
  max-width: 92vw;
  background: var(--bg-elevated);
  border: 1px solid var(--border-subtle);
  border-radius: 12px;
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
  padding: 14px 16px;
  border-bottom: 1px solid var(--border-hairline);
}
.cmdk-caret { color: var(--fg-muted); font-size: 17px; }
.cmdk-input {
  flex: 1;
  border: 0;
  background: transparent;
  font-size: 16px;
  color: var(--fg-primary);
  outline: none;
}
.cmdk-input::placeholder { color: var(--fg-muted); }
.cmdk-list {
  max-height: 400px;
  overflow-y: auto;
  padding: 6px;
}
.cmdk-group {
  padding: 8px 10px 4px;
  font-family: var(--mono);
  font-size: 12.5px;
  color: var(--fg-muted);
  text-transform: uppercase;
  letter-spacing: 0.04em;
}
.cmdk-item {
  width: 100%;
  text-align: left;
  padding: 10px 12px;
  border-radius: 7px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  font-size: 15px;
  color: var(--fg-secondary);
}
.cmdk-item:hover,
.cmdk-item.active {
  background: var(--bg-active);
  color: var(--fg-primary);
}
.cmdk-item-left { display: inline-flex; align-items: center; gap: 10px; min-width: 0; }
.cmdk-item-title { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.cmdk-item-sub { font-family: var(--mono); font-size: 13px; color: var(--fg-muted); flex-shrink: 0; }
.cmdk-empty {
  padding: 20px;
  text-align: center;
  color: var(--fg-muted);
  font-family: var(--mono);
  font-size: 14px;
}

.toast {
  position: fixed;
  bottom: 20px;
  right: 20px;
  padding: 10px 16px;
  border-radius: 8px;
  background: var(--bg-elevated);
  border: 1px solid var(--border-subtle);
  color: var(--fg-primary);
  font-family: var(--mono);
  font-size: 14px;
  box-shadow: var(--shadow-modal);
  opacity: 0;
  transform: translateY(6px);
  pointer-events: none;
  transition: all 0.16s ease;
  z-index: 95;
}
.toast.show { opacity: 1; transform: translateY(0); }

@media (max-width: 860px) {
  :root { --stream-pad-x: 12px; }
  .shell { grid-template-columns: 0px minmax(0, 1fr); }
  .shell.sidebar-open-mobile { grid-template-columns: min(var(--sb-width), 86vw) minmax(0, 1fr); }
  .sb-resizer { display: none; }
  .stream-scroll { padding: var(--sp-4) var(--stream-pad-x) var(--sp-6); }
  .composer-area { padding: 10px var(--stream-pad-x) 14px; }
  .scope-right { display: none; }
}
`;
