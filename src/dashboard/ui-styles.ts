export const dashboardCss = String.raw`
/* ==================== Semantic Design Tokens ==================== */
/* Default follows OS / browser prefers-color-scheme; html[data-theme] overrides explicitly */
:root {
  color-scheme: light dark;
  --bg: #ffffff;
  --sidebar: #f7f7f9;
  --surface: #ffffff;
  --surface-2: #f2f3f6;
  --composer: #f7f7f9;
  --user-bubble: #eff1f5;
  --hover: rgba(15, 23, 42, 0.045);
  --active: rgba(15, 23, 42, 0.08);
  --line: rgba(15, 23, 42, 0.085);
  --line-strong: rgba(15, 23, 42, 0.16);
  --text: #14161a;
  --text-2: #545b68;
  --text-3: #858d9c;
  --code-bg: rgba(15, 23, 42, 0.055);

  --accent: #14161a;
  --accent-fg: #ffffff;
  --accent-soft: rgba(20, 22, 26, 0.075);

  --ok: #15803d;
  --ok-dot: #16a34a;
  --ok-soft: rgba(22, 163, 74, 0.11);
  --ok-border: rgba(22, 163, 74, 0.28);

  --info: #1d4ed8;
  --info-dot: #2563eb;
  --info-soft: rgba(37, 99, 235, 0.09);
  --info-border: rgba(37, 99, 235, 0.26);

  --warn: #b45309;
  --warn-dot: #d97706;
  --warn-soft: rgba(217, 119, 6, 0.12);
  --warn-border: rgba(217, 119, 6, 0.32);

  --err: #dc2626;
  --err-dot: #ef4444;
  --err-soft: rgba(239, 68, 68, 0.11);
  --err-border: rgba(239, 68, 68, 0.3);

  --stall-warn-bg: rgba(217, 119, 6, 0.12);
  --stall-warn-border: rgba(217, 119, 6, 0.34);
  --stall-warn-fg: #b45309;
  --stall-hard-bg: rgba(239, 68, 68, 0.12);
  --stall-hard-border: rgba(239, 68, 68, 0.36);
  --stall-hard-fg: #dc2626;
  --stall-interrupted-bg: rgba(100, 116, 139, 0.13);
  --stall-interrupted-border: rgba(100, 116, 139, 0.32);
  --stall-interrupted-fg: #475569;

  --include-bg: rgba(15, 23, 42, 0.05);
  --include-border: rgba(15, 23, 42, 0.15);
  --include-fg: #14161a;
  --include-mark: #15803d;

  --exclude-bg: rgba(239, 68, 68, 0.08);
  --exclude-border: rgba(239, 68, 68, 0.28);
  --exclude-fg: #b91c1c;
  --exclude-mark: #dc2626;

  --node-local-bg: rgba(15, 23, 42, 0.045);
  --node-local-border: rgba(15, 23, 42, 0.14);
  --node-local-fg: #4b5563;
  --node-remote-bg: rgba(37, 99, 235, 0.1);
  --node-remote-border: rgba(37, 99, 235, 0.3);
  --node-remote-fg: #1d4ed8;

  --shadow-sm: 0 1px 2px rgba(15, 23, 42, 0.05);
  --shadow-md: 0 12px 32px rgba(15, 23, 42, 0.12);
  --shadow-lg: 0 24px 60px rgba(15, 23, 42, 0.18);

  --sans: -apple-system, BlinkMacSystemFont, "Inter", "SF Pro Text", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
  --mono: ui-monospace, SFMono-Regular, "SF Mono", "JetBrains Mono", Menlo, Consolas, monospace;

  /* Resizable Split View Layout Tokens */
  --rail-width: 340px;
  --right-inspector-width: 368px;
  --focus-queue-width: 324px;
  --center-content-max: 980px;
  --prose-measure: 68ch;
  --sash-active: var(--info-dot);
  --sash-snap: var(--warn-dot);
}

@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    color-scheme: dark;
    --bg: #111214;
    --sidebar: #16171b;
    --surface: #1b1d22;
    --surface-2: #21242b;
    --composer: #1a1c21;
    --user-bubble: #23262e;
    --hover: rgba(255, 255, 255, 0.055);
    --active: rgba(255, 255, 255, 0.095);
    --line: rgba(255, 255, 255, 0.08);
    --line-strong: rgba(255, 255, 255, 0.15);
    --text: #eceef2;
    --text-2: #9ba2b0;
    --text-3: #656c7a;
    --code-bg: rgba(255, 255, 255, 0.07);

    --accent: #eceef2;
    --accent-fg: #111214;
    --accent-soft: rgba(255, 255, 255, 0.1);

    --ok: #34d399;
    --ok-dot: #34d399;
    --ok-soft: rgba(52, 211, 153, 0.13);
    --ok-border: rgba(52, 211, 153, 0.32);

    --info: #60a5fa;
    --info-dot: #60a5fa;
    --info-soft: rgba(96, 165, 250, 0.14);
    --info-border: rgba(96, 165, 250, 0.32);

    --warn: #f5b942;
    --warn-dot: #f5b942;
    --warn-soft: rgba(245, 185, 66, 0.14);
    --warn-border: rgba(245, 185, 66, 0.34);

    --err: #f87171;
    --err-dot: #f87171;
    --err-soft: rgba(248, 113, 113, 0.14);
    --err-border: rgba(248, 113, 113, 0.34);

    --stall-warn-bg: rgba(245, 185, 66, 0.15);
    --stall-warn-border: rgba(245, 185, 66, 0.38);
    --stall-warn-fg: #f5b942;
    --stall-hard-bg: rgba(248, 113, 113, 0.16);
    --stall-hard-border: rgba(248, 113, 113, 0.42);
    --stall-hard-fg: #f87171;
    --stall-interrupted-bg: rgba(148, 163, 184, 0.15);
    --stall-interrupted-border: rgba(148, 163, 184, 0.34);
    --stall-interrupted-fg: #cbd5e1;

    --include-bg: rgba(255, 255, 255, 0.065);
    --include-border: rgba(255, 255, 255, 0.15);
    --include-fg: #eceef2;
    --include-mark: #34d399;

    --exclude-bg: rgba(248, 113, 113, 0.13);
    --exclude-border: rgba(248, 113, 113, 0.34);
    --exclude-fg: #fca5a5;
    --exclude-mark: #f87171;

    --node-local-bg: rgba(255, 255, 255, 0.06);
    --node-local-border: rgba(255, 255, 255, 0.15);
    --node-local-fg: #b6bfd0;
    --node-remote-bg: rgba(96, 165, 250, 0.16);
    --node-remote-border: rgba(96, 165, 250, 0.38);
    --node-remote-fg: #93c5fd;

    --shadow-sm: 0 1px 2px rgba(0, 0, 0, 0.25);
    --shadow-md: 0 14px 36px rgba(0, 0, 0, 0.42);
    --shadow-lg: 0 26px 68px rgba(0, 0, 0, 0.6);
  }
}

html[data-theme="dark"] {
  color-scheme: dark;
  --bg: #111214;
  --sidebar: #16171b;
  --surface: #1b1d22;
  --surface-2: #21242b;
  --composer: #1a1c21;
  --user-bubble: #23262e;
  --hover: rgba(255, 255, 255, 0.055);
  --active: rgba(255, 255, 255, 0.095);
  --line: rgba(255, 255, 255, 0.08);
  --line-strong: rgba(255, 255, 255, 0.15);
  --text: #eceef2;
  --text-2: #9ba2b0;
  --text-3: #656c7a;
  --code-bg: rgba(255, 255, 255, 0.07);

  --accent: #eceef2;
  --accent-fg: #111214;
  --accent-soft: rgba(255, 255, 255, 0.1);

  --ok: #34d399;
  --ok-dot: #34d399;
  --ok-soft: rgba(52, 211, 153, 0.13);
  --ok-border: rgba(52, 211, 153, 0.32);

  --info: #60a5fa;
  --info-dot: #60a5fa;
  --info-soft: rgba(96, 165, 250, 0.14);
  --info-border: rgba(96, 165, 250, 0.32);

  --warn: #f5b942;
  --warn-dot: #f5b942;
  --warn-soft: rgba(245, 185, 66, 0.14);
  --warn-border: rgba(245, 185, 66, 0.34);

  --err: #f87171;
  --err-dot: #f87171;
  --err-soft: rgba(248, 113, 113, 0.14);
  --err-border: rgba(248, 113, 113, 0.34);

  --stall-warn-bg: rgba(245, 185, 66, 0.15);
  --stall-warn-border: rgba(245, 185, 66, 0.38);
  --stall-warn-fg: #f5b942;
  --stall-hard-bg: rgba(248, 113, 113, 0.16);
  --stall-hard-border: rgba(248, 113, 113, 0.42);
  --stall-hard-fg: #f87171;
  --stall-interrupted-bg: rgba(148, 163, 184, 0.15);
  --stall-interrupted-border: rgba(148, 163, 184, 0.34);
  --stall-interrupted-fg: #cbd5e1;

  --node-local-bg: rgba(255, 255, 255, 0.06);
  --node-local-border: rgba(255, 255, 255, 0.15);
  --node-local-fg: #b6bfd0;
  --node-remote-bg: rgba(96, 165, 250, 0.16);
  --node-remote-border: rgba(96, 165, 250, 0.38);
  --node-remote-fg: #93c5fd;

  --include-bg: rgba(255, 255, 255, 0.065);
  --include-border: rgba(255, 255, 255, 0.15);
  --include-fg: #eceef2;
  --include-mark: #34d399;

  --exclude-bg: rgba(248, 113, 113, 0.13);
  --exclude-border: rgba(248, 113, 113, 0.34);
  --exclude-fg: #fca5a5;
  --exclude-mark: #f87171;

  --shadow-sm: 0 1px 2px rgba(0, 0, 0, 0.25);
  --shadow-md: 0 14px 36px rgba(0, 0, 0, 0.42);
  --shadow-lg: 0 26px 68px rgba(0, 0, 0, 0.6);
}

html[data-theme="light"] {
  color-scheme: light;
}

/* ==================== Reset & Base ==================== */
*, *::before, *::after { box-sizing: border-box; }
html, body {
  width: 100%;
  height: 100%;
  margin: 0;
  padding: 0;
  overflow: hidden;
}
body {
  font-family: var(--sans);
  font-size: 13.5px;
  line-height: 1.55;
  color: var(--text);
  background: var(--bg);
  -webkit-font-smoothing: antialiased;
  -moz-osx-font-smoothing: grayscale;
}
button, input, select, textarea { font: inherit; color: inherit; }
button { cursor: pointer; border: 0; background: none; padding: 0; }
button:disabled, input:disabled, select:disabled, textarea:disabled { cursor: not-allowed; opacity: 0.5; }
button:focus-visible, a:focus-visible, input:focus-visible, select:focus-visible, textarea:focus-visible, summary:focus-visible {
  outline: 2px solid var(--line-strong);
  outline-offset: 2px;
}
a { color: inherit; text-decoration: none; }
[hidden] { display: none !important; }
.tnum { font-variant-numeric: tabular-nums; }
.mono { font-family: var(--mono); }
.meta-muted { color: var(--text-3); font-size: 12px; }

::-webkit-scrollbar { width: 6px; height: 6px; }
::-webkit-scrollbar-track { background: transparent; }
::-webkit-scrollbar-thumb { background: var(--line-strong); border-radius: 999px; }

/* ==================== Shell: Persistent Topbar + Split View ==================== */
.app {
  position: fixed;
  inset: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background: var(--bg);
}
.shell {
  flex: 1;
  min-height: 0;
  position: relative;
  display: flex;
  overflow: hidden;
  background: var(--bg);
}
.workbench-topbar.topbar {
  height: 48px;
  flex-shrink: 0;
  padding: 0 12px;
  border-bottom: 1px solid var(--line);
  background: var(--sidebar);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  overflow: hidden;
  z-index: 40;
}
.topbar-left,
.topbar-right {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.topbar-left { flex: 0 1 auto; }
.topbar-center {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  justify-content: center;
}
.topbar-right {
  flex: 1 1 auto;
  justify-content: flex-end;
  overflow: hidden;
}
.topbar-cmd-btn {
  padding: 0 7px;
  font-size: 11px;
  color: var(--text-3);
  background: var(--bg);
}
.rail-personality {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
.rail.is-focus-mode {
  width: var(--focus-queue-width);
}
.rail.is-focus-mode.floating {
  width: min(330px, 92vw);
}
.shell-scrim {
  position: absolute;
  inset: 0;
  background: rgba(0, 0, 0, 0.42);
  z-index: 25;
}
.drawer-backdrop { display: none; }

/* Layout Thrashing Suppression during active Sash drag */
body.is-resizing,
body.is-resizing * {
  cursor: col-resize !important;
  user-select: none !important;
  -webkit-user-select: none !important;
}
body.is-resizing .shell * {
  transition: none !important;
}

/* Standard Resizable Split Sash (1px hairline + 8px hit zone + delayed hover highlight) */
.split-sash {
  position: relative;
  width: 1px;
  flex-shrink: 0;
  background: var(--line);
  z-index: 34;
  outline: none;
  touch-action: none;
}
.split-sash::before {
  content: "";
  position: absolute;
  top: 0;
  bottom: 0;
  left: -4px;
  right: -3px;
  cursor: col-resize;
  z-index: 2;
}
.split-sash::after {
  content: "";
  position: absolute;
  top: 0;
  bottom: 0;
  left: -1px;
  width: 3px;
  background: var(--sash-active);
  opacity: 0;
  pointer-events: none;
  transition: opacity 150ms ease 130ms, background 120ms ease;
  z-index: 3;
}
.split-sash:hover::after {
  opacity: 0.9;
}
.split-sash:focus-visible::after,
.split-sash.dragging::after {
  opacity: 1;
  transition: opacity 0ms linear 0ms;
}
.split-sash.snap-collapse::after {
  background: var(--sash-snap);
  opacity: 1;
}
.split-sash-hud {
  position: absolute;
  top: 56px;
  left: 50%;
  transform: translateX(-50%);
  padding: 2px 8px;
  border-radius: 999px;
  background: var(--accent);
  color: var(--accent-fg);
  font-family: var(--mono);
  font-size: 11px;
  font-weight: 600;
  white-space: nowrap;
  box-shadow: var(--shadow-md);
  pointer-events: none;
  opacity: 0;
  z-index: 60;
}
.split-sash.dragging .split-sash-hud,
.split-sash:focus-visible .split-sash-hud {
  opacity: 1;
}
.split-sash.snap-collapse .split-sash-hud {
  background: var(--warn-dot);
  color: #ffffff;
}
html[data-theme="dark"] .split-sash.snap-collapse .split-sash-hud {
  color: #111214;
}

/* ==================== Left Rail (Agent Loop Status Menu) ==================== */
.rail {
  width: var(--rail-width);
  flex-shrink: 0;
  background: var(--sidebar);
  display: flex;
  flex-direction: column;
  min-height: 0;
  z-index: 30;
  container-type: inline-size;
  container-name: rail;
}
.rail.collapsed { display: none; }
.rail.snap-collapse-preview { opacity: 0.45; }
.rail.floating {
  position: absolute;
  left: 0;
  top: 0;
  bottom: 0;
  width: min(330px, 92vw);
  border-right: 1px solid var(--line-strong);
  box-shadow: var(--shadow-lg);
}

.rail-top.topbar {
  height: 48px;
  flex-shrink: 0;
  padding: 0 10px 0 14px;
  border-bottom: 1px solid var(--line);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  background: var(--sidebar);
}
.brand {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-weight: 640;
  font-size: 13.5px;
  letter-spacing: -0.02em;
  white-space: nowrap;
}
.brand-mark {
  width: 21px;
  height: 21px;
  border-radius: 6px;
  background: var(--accent);
  color: var(--accent-fg);
  display: grid;
  place-items: center;
  font-size: 11px;
  font-weight: 760;
}
.rail-top-actions {
  display: flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
}
.select-compact {
  height: 26px;
  padding: 0 7px;
  border-radius: 6px;
  border: 1px solid var(--line);
  background: var(--bg);
  color: var(--text-2);
  font-size: 12px;
  max-width: 128px;
  cursor: pointer;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.select-compact:hover { border-color: var(--line-strong); color: var(--text); }

.icon-btn {
  width: 28px;
  height: 28px;
  border-radius: 7px;
  color: var(--text-2);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  font-size: 13.5px;
  flex-shrink: 0;
  transition: background 0.12s, color 0.12s;
}
.icon-btn:hover { background: var(--hover); color: var(--text); }
.icon-btn.active { background: var(--active); color: var(--text); }
.icon-btn-text {
  width: auto;
  padding: 0 8px;
  font-size: 12px;
  white-space: nowrap;
  border: 1px solid var(--line);
}
.icon-btn-primary {
  background: var(--accent);
  color: var(--accent-fg);
  border-color: var(--accent);
}
.side-toggle-btn {
  width: auto;
  padding: 0 7px;
}
.side-count-badge, .rinsp-count {
  font-size: 11px;
  padding: 0 5px;
  border-radius: 999px;
  background: var(--active);
  color: var(--text);
  line-height: 16px;
}
.theme-btn { font-size: 14px; }

.stale-banner {
  padding: 7px 12px;
  background: var(--warn-soft);
  color: var(--warn);
  font-size: 12px;
  border-bottom: 1px solid var(--line);
  flex-shrink: 0;
}

.rail-mode-bar {
  padding: 8px 10px 0;
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}
.mode-switch {
  display: inline-flex;
  align-items: center;
  flex-wrap: nowrap;
  white-space: nowrap;
  flex-shrink: 0;
  gap: 2px;
  padding: 2px;
  border-radius: 8px;
  background: var(--hover);
  border: 1px solid var(--line);
}
.mode-btn {
  height: 26px;
  padding: 0 12px;
  border-radius: 6px;
  font-size: 12px;
  color: var(--text-2);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  white-space: nowrap;
  transition: background 0.12s, color 0.12s;
}
.mode-btn:hover { color: var(--text); }
.mode-btn.active {
  background: var(--bg);
  color: var(--text);
  font-weight: 580;
  box-shadow: var(--shadow-sm);
}
.mode-badge {
  font-size: 11px;
  padding: 0 5px;
  border-radius: 999px;
  background: var(--warn-soft);
  color: var(--warn);
  font-weight: 650;
  line-height: 16px;
}
.new-task-btn {
  height: 28px;
  padding: 0 9px;
  border: 1px solid var(--line);
  background: var(--bg);
  font-size: 12px;
  font-weight: 540;
}

.control-bar {
  padding: 8px 10px 10px;
  border-bottom: 1px solid var(--line);
  display: flex;
  flex-direction: column;
  gap: 8px;
  flex-shrink: 0;
}
.filter-tools {
  display: flex;
  align-items: center;
  gap: 6px;
}
.search-box {
  flex: 1;
  min-width: 0;
  height: 29px;
  padding: 0 6px 0 8px;
  border-radius: 7px;
  border: 1px solid var(--line);
  background: var(--bg);
  display: flex;
  align-items: center;
  gap: 6px;
  color: var(--text-3);
}
.search-box:focus-within { border-color: var(--line-strong); color: var(--text-2); }
.search-box input {
  flex: 1;
  min-width: 0;
  border: 0;
  background: transparent;
  outline: none;
  font-size: 12px;
  color: var(--text);
}
.search-box input::placeholder { color: var(--text-3); }
.kbd-trigger {
  font-size: 10.5px;
  padding: 1px 4px;
  border-radius: 4px;
  border: 1px solid var(--line);
  color: var(--text-3);
  background: var(--sidebar);
  line-height: 15px;
  flex-shrink: 0;
}
.kbd-trigger:hover { color: var(--text); border-color: var(--line-strong); }

.tool-btn {
  height: 29px;
  padding: 0 9px;
  border-radius: 7px;
  border: 1px solid var(--line);
  background: var(--bg);
  color: var(--text-2);
  font-size: 12px;
  white-space: nowrap;
  display: inline-flex;
  align-items: center;
  gap: 5px;
}
.tool-btn:hover:not(:disabled) { border-color: var(--line-strong); color: var(--text); }
.tool-btn.active { background: var(--active); border-color: var(--line-strong); color: var(--text); font-weight: 560; }

/* Compact 3x2 Status Filter Matrix */
.kpi-filters {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 4px;
}
.kpi-pill {
  border: 1px solid transparent;
  background: var(--hover);
  color: var(--text-3);
  border-radius: 7px;
  padding: 5px 7px;
  display: grid;
  grid-template-columns: auto 1fr;
  grid-template-rows: auto auto;
  align-items: center;
  column-gap: 4px;
  row-gap: 1px;
  text-align: left;
  font-size: 11px;
  transition: background 0.1s, border-color 0.1s;
}
.kpi-pill > span:not(.dot):not(.num) {
  grid-column: 1 / -1;
  grid-row: 1;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  padding-right: 10px;
}
.kpi-pill > .dot {
  grid-column: 2;
  grid-row: 1;
  justify-self: end;
}
.kpi-pill > .num {
  grid-column: 1 / -1;
  grid-row: 2;
  font-size: 14px;
  font-weight: 660;
  line-height: 1.25;
  color: var(--text-3);
}
.kpi-pill.has-count > .num { color: var(--text); }
.kpi-pill.sev-attention.has-count > .num { color: var(--warn); }
.kpi-pill.sev-failed.has-count > .num { color: var(--err); }
.kpi-pill.sev-running.has-count > .num { color: var(--ok); }
.kpi-pill:hover { background: var(--active); color: var(--text-2); }
.kpi-pill.active {
  background: var(--bg);
  border-color: var(--line-strong);
  color: var(--text-2);
  box-shadow: var(--shadow-sm);
}

.rail-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 8px 8px 14px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.coordinator-strip {
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.strip-label {
  padding: 0 6px;
  font-size: 11.5px;
  font-weight: 560;
  color: var(--text-3);
}
.coord-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.coord-pill {
  width: 100%;
  border: 1px solid var(--line);
  background: var(--bg);
  border-radius: 8px;
  padding: 7px 9px;
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  grid-template-rows: auto auto;
  column-gap: 7px;
  row-gap: 1px;
  align-items: center;
  text-align: left;
  transition: border-color 0.12s, background 0.12s;
}
.coord-pill:hover { border-color: var(--line-strong); }
.coord-pill.selected { background: var(--active); border-color: var(--line-strong); }
.coord-pill .dot { grid-column: 1; grid-row: 1; }
.coord-name {
  grid-column: 2;
  grid-row: 1;
  font-size: 12.5px;
  font-weight: 580;
  color: var(--text);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.coord-state {
  grid-column: 3;
  grid-row: 1;
  font-size: 11px;
  color: var(--text-3);
  white-space: nowrap;
}
.coord-state.running { color: var(--ok); }
.coord-state.attention { color: var(--warn); }
.coord-state.failed { color: var(--err); }
.coord-note {
  grid-column: 2 / -1;
  grid-row: 2;
  font-size: 11.5px;
  color: var(--text-3);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.coord-inspect-hint { display: none; }
.coord-empty { padding: 6px 8px; font-size: 12px; color: var(--text-3); }

/* Pending Batch Verification & PR Delivery Queue Strip */
.delivery-queue-strip {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.delivery-compact-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 5px 8px;
  border-radius: 8px;
  border: 1px solid var(--line);
  background: var(--bg);
  font-size: 11.5px;
}
.delivery-compact-left {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  flex: 1;
}
.delivery-compact-badge {
  font-size: 11px;
  color: var(--text-2);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.delivery-compact-count {
  font-size: 11px;
  font-weight: 620;
  color: var(--text-3);
  flex-shrink: 0;
}
.delivery-queue-panel {
  border: 1px solid var(--line-strong);
  border-radius: 9px;
  background: var(--bg);
  overflow: hidden;
}
.delivery-queue-head {
  padding: 6px 8px;
  background: var(--surface-2);
  border-bottom: 1px solid var(--line);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}
.delivery-queue-panel.collapsed .delivery-queue-head { border-bottom: 0; }
.delivery-collapse-btn {
  display: flex;
  align-items: center;
  gap: 5px;
  font-size: 11.5px;
  font-weight: 620;
  color: var(--text);
  min-width: 0;
  flex: 1;
  text-align: left;
}
.delivery-ready-pill {
  font-size: 10.5px;
  font-weight: 620;
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--ok-soft);
  color: var(--ok);
  border: 1px solid var(--ok-border);
  white-space: nowrap;
}
.delivery-policy-link-btn {
  padding: 2px 7px;
  border-radius: 6px;
  border: 1px solid var(--line-strong);
  background: var(--surface);
  color: var(--text-2);
  font-size: 11px;
  font-weight: 540;
  white-space: nowrap;
  flex-shrink: 0;
}
.delivery-policy-link-btn:hover:not(:disabled) { color: var(--text); border-color: var(--text-3); }
.delivery-policy-link-btn:disabled { opacity: 0.45; cursor: not-allowed; }
.delivery-queue-body {
  padding: 6px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.delivery-group-card {
  border: 1px solid var(--line);
  border-radius: 7px;
  background: var(--sidebar);
  padding: 6px 7px;
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.delivery-group-card.ready { border-color: var(--ok-border); background: var(--bg); }
.delivery-group-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  flex-wrap: wrap;
}
.delivery-group-meta {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  flex: 1;
  flex-wrap: wrap;
}
.delivery-repo-name {
  font-size: 11.5px;
  font-weight: 620;
  color: var(--text);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.delivery-quota-pill {
  font-size: 10px;
  padding: 1px 5px;
  border-radius: 4px;
  background: var(--surface-2);
  color: var(--text-2);
  border: 1px solid var(--line);
  white-space: nowrap;
}
.delivery-trigger-badge {
  font-size: 10.5px;
  font-weight: 580;
  padding: 1px 6px;
  border-radius: 999px;
  white-space: nowrap;
  border: 1px solid var(--line);
  background: var(--surface);
  color: var(--text-2);
}
.delivery-trigger-badge.ok { background: var(--ok-soft); color: var(--ok); border-color: var(--ok-border); }
.delivery-trigger-badge.warn { background: var(--warn-soft); color: var(--warn); border-color: var(--warn-border); }
.delivery-trigger-badge.info { background: var(--info-soft); color: var(--info); border-color: var(--info-border); }
.delivery-blockers-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
  margin-top: -1px;
}
.delivery-blocker-pill {
  font-size: 10px;
  font-weight: 560;
  padding: 1px 6px;
  border-radius: 4px;
  background: var(--warn-soft);
  color: var(--warn);
  border: 1px solid var(--warn-border);
  white-space: nowrap;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
}
.delivery-cross-pill {
  font-size: 10px;
  font-weight: 560;
  padding: 1px 4px;
  border-radius: 4px;
  background: var(--info-soft);
  color: var(--info);
  border: 1px solid var(--info-border);
  white-space: nowrap;
  flex-shrink: 0;
}
.delivery-batch-btn {
  padding: 3px 8px;
  border-radius: 6px;
  background: var(--accent);
  color: var(--accent-fg);
  font-size: 11px;
  font-weight: 580;
  white-space: nowrap;
  flex-shrink: 0;
}
.delivery-batch-btn:disabled { opacity: 0.42; cursor: not-allowed; }
.delivery-group-items { display: flex; flex-direction: column; gap: 3px; }
.delivery-queue-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 5px;
  padding: 4px 5px;
  border-radius: 6px;
  background: var(--bg);
  border: 1px solid var(--line);
}
.delivery-item-link {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  flex: 1;
  text-align: left;
  font-size: 11.5px;
  color: var(--text);
}
.delivery-item-link:hover .delivery-item-title { text-decoration: underline; }
.delivery-item-title {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
}
.delivery-item-right { display: flex; align-items: center; gap: 4px; flex-shrink: 0; }
.delivery-wait-pill {
  font-size: 10.5px;
  color: var(--text-3);
  padding: 1px 4px;
  border-radius: 4px;
  background: var(--surface-2);
}
.delivery-urgent-pill {
  font-size: 10px;
  font-weight: 600;
  padding: 1px 5px;
  border-radius: 4px;
  background: var(--err-soft);
  color: var(--err);
  border: 1px solid var(--err-border);
  white-space: nowrap;
}
.delivery-split-btn {
  padding: 2px 6px;
  border-radius: 5px;
  border: 1px solid var(--line-strong);
  background: var(--surface);
  color: var(--text-2);
  font-size: 10.5px;
  font-weight: 560;
  white-space: nowrap;
}
.delivery-split-btn:hover:not(:disabled) { color: var(--text); border-color: var(--text-3); }
.delivery-split-btn:disabled { opacity: 0.42; cursor: not-allowed; }

/* Single-Column Grouped Task List inside Rail */
.primary-pane { min-width: 0; }
.scheme-b-grid {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.triage-col {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
}
.lane-card {
  background: transparent;
  border: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.lane-card.is-empty-hidden { display: none; }
.lane-header {
  padding: 2px 6px 4px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}
.lane-title {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 11.5px;
  font-weight: 560;
  color: var(--text-3);
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.lane-count {
  font-size: 11px;
  color: var(--text-3);
}
.lane-sub { display: none; }
.lane-body {
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.compact-row, .urgent-item {
  width: 100%;
  border: 0;
  background: transparent;
  border-radius: 8px;
  padding: 7px 8px;
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  column-gap: 7px;
  align-items: start;
  text-align: left;
  transition: background 0.1s;
}
.compact-row:hover, .urgent-item:hover { background: var(--hover); }
.compact-row.selected, .urgent-item.selected { background: var(--active); }
.compact-row.archived-row { opacity: 0.72; }
.compact-row-badge {
  padding-top: 2px;
}
.compact-row-badge .status-badge {
  padding: 0;
  border: 0;
  background: transparent;
  gap: 0;
  font-size: 0;
  line-height: 0;
  width: 10px;
  height: 16px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}
.compact-row-badge .status-badge > *:not(.dot) { display: none; }
.compact-row-badge .status-badge .dot { width: 6px; height: 6px; }
.compact-row-main {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.compact-row-head {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
}
.compact-row-head .id-chip {
  padding: 0;
  border: 0;
  background: transparent;
  font-family: var(--mono);
  font-size: 11.5px;
  font-weight: 500;
  color: var(--text-3);
  flex-shrink: 0;
  overflow: visible;
  max-width: none;
}
.title-ref-key {
  font-family: var(--mono);
  font-size: 12px;
  color: var(--text-3);
  flex-shrink: 0;
  margin-right: 6px;
}
.compact-row-title {
  flex: 1;
  font-size: 12.5px;
  font-weight: 500;
  color: var(--text);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  min-width: 0;
}
.compact-row-head .trust-pill { display: none; }
.compact-row-head .trust-pill.trust-auto,
.compact-row-head .trust-pill.trust-manual {
  display: inline-flex;
  font-size: 10px;
  padding: 0 4px;
  line-height: 15px;
  opacity: 0.75;
}
.compact-row-sub {
  font-size: 11.5px;
  color: var(--text-3);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.compact-row-proj { display: none; }
.micro-pill-strip { display: flex; flex-wrap: nowrap; overflow: hidden; gap: 4px; }
.time-cell {
  font-family: var(--mono);
  font-size: 11px;
  color: var(--text-3);
  white-space: nowrap;
  padding-top: 1px;
}

/* Urgent row inside rail */
.urgent-item {
  display: flex;
  flex-direction: column;
  gap: 4px;
  border: 1px solid var(--line);
  background: var(--bg);
  margin-bottom: 4px;
}
.urgent-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}
.urgent-top-left {
  display: flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
  flex-wrap: wrap;
}
.urgent-title {
  font-size: 12.5px;
  font-weight: 560;
  color: var(--text);
  line-height: 1.4;
}
.urgent-parent, .urgent-reason, .urgent-rec, .urgent-dest {
  font-size: 11.5px;
  color: var(--text-2);
  line-height: 1.4;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.urgent-decision .urgent-reason { -webkit-line-clamp: 2; }
.urgent-decision .urgent-rec { -webkit-line-clamp: 1; }
.focus-queue-item .urgent-reason { -webkit-line-clamp: 1; }
.urgent-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
  margin-top: 2px;
}
.urgent-btn {
  padding: 3px 8px;
  border-radius: 6px;
  font-size: 11.5px;
  font-weight: 520;
  border: 1px solid var(--line-strong);
  background: var(--surface);
  color: var(--text);
}
.urgent-btn:hover:not(:disabled) { background: var(--hover); }
.urgent-btn.primary { background: var(--accent); border-color: var(--accent); color: var(--accent-fg); }

.secondary-section summary {
  list-style: none;
  padding: 4px 6px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  cursor: pointer;
  font-size: 11.5px;
  color: var(--text-3);
  border-radius: 6px;
}
.secondary-section summary::-webkit-details-marker { display: none; }
.secondary-section summary:hover { background: var(--hover); color: var(--text-2); }
.sec-sum-left { display: inline-flex; align-items: center; gap: 6px; }
.sec-note { display: none; }
.archived-list { display: flex; flex-direction: column; gap: 1px; margin-top: 2px; }

/* Rail Bottom Dock */
.rail-dock {
  padding: 8px 10px;
  border-top: 1px solid var(--line);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  background: var(--sidebar);
  flex-shrink: 0;
}
.rail-dock-left {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  flex: 1;
}
.health-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11.5px;
  color: var(--text-2);
  padding: 2px 4px;
  margin-left: -4px;
  border-radius: 5px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 100%;
  min-width: 0;
}
.health-chip #runtime-status {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}
.health-chip:hover { background: var(--hover); color: var(--text); }
.chip-sep { color: var(--text-3); flex-shrink: 0; }
.readonly-pill {
  font-size: 11px;
  color: var(--warn);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.readonly-pill.writable {
  color: var(--ok);
}
.rules-trigger-btn {
  height: 27px;
  padding: 0 8px;
  border-radius: 6px;
  border: 1px solid var(--line);
  background: var(--bg);
  color: var(--text-2);
  font-size: 11.5px;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}
.rules-trigger-btn:hover { border-color: var(--line-strong); color: var(--text); }
.rules-trigger-count { color: var(--text-3); font-size: 11px; }

/* Left Rail Container Queries: adaptive density from 260px to 520px without layout breakage */
@container rail (max-width: 295px) {
  .rail-top.topbar { padding: 0 8px 0 10px; gap: 5px; }
  .brand { font-size: 12.5px; gap: 6px; }
  .rail-top-actions { gap: 2px; }
  .select-compact { max-width: 90px; font-size: 11px; padding: 0 5px; }
  .rail-mode-bar { padding: 7px 8px 0; gap: 4px; }
  .mode-btn { font-size: 11.5px; gap: 3px; }
  .control-bar { padding: 7px 8px 9px; gap: 6px; }
  .kbd-trigger { display: none; }
  .archive-toggle-btn { padding: 0 7px; font-size: 11.5px; }
  .kpi-filters { gap: 3px; }
  .kpi-pill { padding: 4px 5px; font-size: 10.5px; }
  .kpi-pill > span:not(.dot):not(.num) { padding-right: 8px; }
  .kpi-pill > .num { font-size: 13px; }
  .compact-row-head .node-badge-compact,
  .compact-row-head .trust-pill,
  .urgent-top-left .project-chip,
  .micro-pill-strip .micro-pill:nth-child(n + 2),
  .delivery-compact-bar .delivery-policy-link-btn { display: none; }
  .rail-dock { padding: 7px 8px; gap: 4px; }
  .health-chip { font-size: 11px; gap: 4px; }
  .rules-trigger-btn { padding: 0 6px; }
  .rules-trigger-label { display: none; }
}

@container rail (min-width: 396px) {
  .select-compact { max-width: 176px; }
  .kpi-pill { padding: 6px 9px; font-size: 11.5px; }
  .compact-row {
    grid-template-columns: auto minmax(0, 1fr) auto auto;
    padding: 8px 9px;
  }
  .compact-row-proj {
    display: inline-flex;
    align-items: center;
    padding-top: 1px;
  }
  .compact-row-head .trust-pill {
    display: inline-flex;
    font-size: 10px;
    padding: 0 5px;
    line-height: 15px;
  }
  .urgent-reason { -webkit-line-clamp: 3; }
}

@container rail (min-width: 452px) {
  .kpi-pill {
    grid-template-columns: auto minmax(0, 1fr) auto;
    grid-template-rows: auto;
    column-gap: 6px;
    padding: 6px 10px;
  }
  .kpi-pill > .dot {
    grid-column: 1;
    grid-row: 1;
    justify-self: start;
  }
  .kpi-pill:has(> .dot) > span:not(.dot):not(.num) {
    grid-column: 2;
    grid-row: 1;
    padding-right: 0;
  }
  .kpi-pill:not(:has(> .dot)) > span:not(.dot):not(.num) {
    grid-column: 1 / 3;
    grid-row: 1;
    padding-right: 0;
  }
  .kpi-pill > .num {
    grid-column: 3;
    grid-row: 1;
    justify-self: end;
    font-size: 14px;
  }
}

/* ==================== Dots & Badges ==================== */
.dot {
  width: 6px;
  height: 6px;
  border-radius: 999px;
  background: var(--text-3);
  flex-shrink: 0;
  display: inline-block;
}
.dot.attention, .dot.amber { background: var(--warn-dot); }
.dot.failed, .dot.red { background: var(--err-dot); }
.dot.running, .dot.green, .dot.ok { background: var(--ok-dot); }
.dot.idle { background: var(--text-3); opacity: 0.55; }
.dot.completed { background: var(--ok-dot); opacity: 0.45; }
.dot.pulse { box-shadow: 0 0 0 3px var(--ok-soft); }

.status-badge {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 7px;
  border-radius: 999px;
  font-size: 11.5px;
  font-weight: 550;
  white-space: nowrap;
  flex-shrink: 0;
  background: var(--surface-2);
  color: var(--text-2);
  border: 1px solid var(--line);
}
.status-badge.attention { background: var(--warn-soft); color: var(--warn); border-color: transparent; }
.status-badge.failed { background: var(--err-soft); color: var(--err); border-color: transparent; }
.status-badge.running { background: var(--ok-soft); color: var(--ok); border-color: transparent; }
.status-badge.completed { background: var(--ok-soft); color: var(--ok); border-color: transparent; }
.status-badge.completed.terminated { background: var(--surface-2); color: var(--text-3); }
.status-sub { font-weight: 450; opacity: 0.85; }
.status-icon { font-size: 10px; line-height: 1; }
.stale-micro { font-size: 10px; color: var(--warn); margin-left: 3px; }

.project-chip, .micro-pill, .identity-chip, .copy-chip, .ext-chip, .doc-chip, .id-chip, .ref-pill, .trust-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 7px;
  border-radius: 6px;
  font-size: 11.5px;
  background: var(--surface-2);
  border: 1px solid var(--line);
  color: var(--text-2);
  white-space: nowrap;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
}
.copy-chip:hover, .ext-chip:hover, .doc-chip:hover, .id-chip:hover, .ref-pill:hover {
  border-color: var(--line-strong);
  color: var(--text);
}
.doc-chip { cursor: pointer; background: var(--surface); }
.primary-pane .urgent-dest { display: none; }
.id-chip, .ref-pill { flex-shrink: 0; overflow: visible; font-family: var(--mono); }
.id-chip.warn { background: var(--warn-soft); color: var(--warn); border-color: transparent; }
.id-chip.err { background: var(--err-soft); color: var(--err); border-color: transparent; }
.micro-pill.warn { background: var(--warn-soft); color: var(--warn); border-color: transparent; }
.micro-pill.ok { background: var(--ok-soft); color: var(--ok); border-color: transparent; }
.micro-pill.muted { background: var(--surface-2); color: var(--text-3); border-color: var(--line); }
.micro-pill.err { background: var(--err-soft); color: var(--err); border-color: transparent; }
.trust-pill.trust-auto { color: var(--ok); }
.trust-pill.trust-manual { color: var(--warn); }

/* ==================== Center Workspace ==================== */
.workspace {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  min-height: 0;
  background: var(--bg);
  position: relative;
}

.workspace-empty {
  flex: 1;
  display: flex;
  flex-direction: column;
  min-height: 0;
}
.workspace-empty-bar {
  height: 48px;
  padding: 0 14px;
  border-bottom: 1px solid var(--line);
  display: flex;
  align-items: center;
  gap: 8px;
}
.workspace-empty-label { font-size: 13px; color: var(--text-3); }
.workspace-empty-card {
  margin: auto;
  max-width: 440px;
  padding: 24px;
  text-align: center;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 12px;
}
.workspace-empty-mark {
  width: 40px;
  height: 40px;
  border-radius: 12px;
  background: var(--accent);
  color: var(--accent-fg);
  display: grid;
  place-items: center;
  font-size: 18px;
  font-weight: 760;
}
.workspace-empty-title { margin: 0; font-size: 18px; font-weight: 640; letter-spacing: -0.02em; }
.workspace-empty-sub { margin: 0; font-size: 13px; color: var(--text-2); line-height: 1.65; }
.workspace-empty-actions { display: flex; flex-wrap: wrap; justify-content: center; gap: 8px; margin-top: 4px; }
.empty-action-btn {
  height: 34px;
  padding: 0 14px;
  border-radius: 8px;
  border: 1px solid var(--line-strong);
  background: var(--surface);
  color: var(--text);
  font-size: 13px;
  font-weight: 520;
}
.empty-action-btn:hover { background: var(--hover); }
.empty-action-btn.primary { background: var(--accent); border-color: var(--accent); color: var(--accent-fg); }

/* Drawer becomes the full-width Center Canvas + Right Inspector */
.drawer {
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: row;
  background: var(--bg);
  position: relative;
  overflow: hidden;
}
.drawer.closed { display: none; }

.drawer-main {
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  background: var(--bg);
  position: relative;
}

.drawer-header {
  height: 48px;
  flex-shrink: 0;
  padding: 0 14px;
  border-bottom: 1px solid var(--line);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  background: var(--bg);
}
.drawer-title-row {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex: 1;
}
.drawer-title {
  margin: 0;
  font-size: 13.5px;
  font-weight: 580;
  color: var(--text);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  min-width: 0;
}
.drawer-header-actions {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

.drawer-subbar {
  min-height: 36px;
  flex-shrink: 0;
  padding: 0 16px;
  border-bottom: 1px solid var(--line);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  overflow-x: auto;
}
.drawer-subbar::-webkit-scrollbar { display: none; }
.tab-list {
  display: flex;
  align-items: center;
  gap: 2px;
}
.d-tab {
  position: relative;
  height: 36px;
  padding: 0 10px;
  font-size: 12.5px;
  color: var(--text-2);
  display: inline-flex;
  align-items: center;
  gap: 5px;
  white-space: nowrap;
}
.d-tab:hover { color: var(--text); }
.d-tab.active { color: var(--text); font-weight: 580; }
.d-tab.active::after {
  content: "";
  position: absolute;
  left: 10px;
  right: 10px;
  bottom: 0;
  height: 2px;
  border-radius: 2px;
  background: var(--text);
}
.tab-badge {
  font-size: 11px;
  padding: 0 5px;
  border-radius: 999px;
  background: var(--surface-2);
  color: var(--text-2);
}
.tab-badge.err { background: var(--err-soft); color: var(--err); }

.stream-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.live-quiet-status {
  font-size: 11.5px;
  color: var(--text-3);
  white-space: nowrap;
  flex-shrink: 0;
}
.live-quiet-status.following { color: var(--ok); }
.debug-toggle-btn.active {
  background: var(--active);
  border-color: var(--line-strong);
  color: var(--text);
}
.drawer-debug-panel {
  flex-shrink: 0;
  padding: 7px 16px;
  border-bottom: 1px solid var(--line);
  background: var(--sidebar);
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.debug-telemetry-row {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.debug-chip {
  font-size: 11px;
  padding: 2px 7px;
  border-radius: 5px;
  background: var(--bg);
  border: 1px solid var(--line);
  color: var(--text-2);
  white-space: nowrap;
}
.turn-debug-id {
  display: none;
  font-family: var(--mono);
  font-size: 10.5px;
  opacity: 0.72;
  margin-left: 6px;
}
.drawer-main.show-debug .turn-debug-id {
  display: inline;
}
.stream-filters { display: flex; align-items: center; gap: 2px; }
.sf-btn {
  padding: 2px 7px;
  border-radius: 5px;
  font-size: 11.5px;
  color: var(--text-3);
  white-space: nowrap;
}
.sf-btn:hover { background: var(--hover); color: var(--text-2); }
.sf-btn.active { background: var(--active); color: var(--text); }
.stream-controls {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 11.5px;
  color: var(--text-3);
  white-space: nowrap;
}
.follow-indicator.following { color: var(--ok); }

/* Guidance banner inside center stream */
#drawer-guidance-slot { flex-shrink: 0; }
#drawer-guidance-slot:empty { display: none; }
.guidance-banner {
  margin: 10px auto 6px;
  width: min(var(--center-content-max), calc(100% - 36px));
  padding: 12px 14px;
  border-radius: 10px;
  border: 1px solid var(--line-strong);
  border-left: 3px solid var(--warn);
  background: var(--surface);
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.guidance-banner.failed { border-left-color: var(--err); }
.guidance-head { display: flex; align-items: center; justify-content: space-between; font-size: 12.5px; font-weight: 600; color: var(--warn); }
.guidance-banner.failed .guidance-head { color: var(--err); }
.guidance-body { font-size: 12.5px; color: var(--text-2); line-height: 1.55; white-space: pre-wrap; word-break: break-word; max-width: var(--prose-measure); }
.guidance-meta { font-size: 11.5px; color: var(--text-3); }
.guidance-dest-list { display: flex; flex-direction: column; gap: 6px; }
.guidance-dest-box { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 7px 10px; border-radius: 7px; background: var(--bg); border: 1px solid var(--line); }
.guidance-dest-info { min-width: 0; display: flex; flex-direction: column; }
.guidance-dest-label { font-size: 12px; font-weight: 560; }
.guidance-dest-target { font-size: 11px; color: var(--text-3); font-family: var(--mono); overflow: hidden; text-overflow: ellipsis; }
.guidance-actions, .guidance-local-actions { display: flex; gap: 6px; flex-wrap: wrap; }
.dest-btn { padding: 4px 9px; border-radius: 6px; border: 1px solid var(--line-strong); background: var(--surface-2); font-size: 12px; }
.dest-btn:hover { background: var(--active); }
.copy-mini { padding: 2px 6px; border-radius: 5px; font-size: 11px; color: var(--text-2); border: 1px solid var(--line); }
.copy-mini:hover { color: var(--text); border-color: var(--line-strong); }
.readonly-note { font-size: 12px; color: var(--text-3); }

/* Scrollable Conversation Stream */
.drawer-body-wrap {
  flex: 1;
  min-height: 0;
  position: relative;
  display: flex;
  flex-direction: column;
}
.drawer-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 20px 20px 36px;
}
.drawer-scroll > * {
  max-width: var(--center-content-max);
  margin-left: auto;
  margin-right: auto;
}
.empty-box {
  padding: 28px 16px;
  text-align: center;
  font-size: 13px;
  color: var(--text-3);
}

/* ==================== Native AGY / Codex Chat Timeline ==================== */
.turn-block {
  display: flex;
  flex-direction: column;
  gap: 12px;
  margin-bottom: 22px;
}
.turn-header {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 11.5px;
  color: var(--text-3);
}
.turn-line { flex: 1; height: 1px; background: var(--line); }
.turn-pill { font-family: var(--mono); color: var(--text-3); }
.turn-time { font-family: var(--mono); }
.turn-body {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

/* User Bubble vs. Formatted System Event Strip */
.log-input {
  align-self: flex-end;
  max-width: min(var(--prose-measure), 88%);
  padding: 10px 14px;
  border-radius: 14px;
  border-bottom-right-radius: 4px;
  background: var(--user-bubble);
  color: var(--text);
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.log-input .log-meta-head { justify-content: flex-end; }
.log-input .log-text { font-size: 13.5px; line-height: 1.6; white-space: pre-wrap; word-break: break-word; }

.log-input.is-system {
  align-self: stretch;
  max-width: 100%;
  width: 100%;
  padding: 0;
  border-radius: 0;
  background: transparent;
  gap: 0;
}
.log-input.is-system > .log-meta-head { display: none; }
.log-input.is-system > .log-text { white-space: normal; }

.sys-event {
  border: 1px solid var(--line);
  border-radius: 9px;
  background: var(--sidebar);
  overflow: hidden;
  transition: border-color 0.12s;
}
.sys-event:hover { border-color: var(--line-strong); }
.sys-event[open] { background: var(--surface); border-color: var(--line-strong); }
.sys-event-sum {
  list-style: none;
  padding: 7px 11px;
  display: flex;
  align-items: center;
  gap: 8px;
  cursor: pointer;
  user-select: none;
  min-width: 0;
}
.sys-event-sum::-webkit-details-marker { display: none; }
.sys-event-caret {
  font-size: 10px;
  color: var(--text-3);
  flex-shrink: 0;
  transition: transform 0.14s ease;
}
.sys-event[open] .sys-event-caret { transform: rotate(90deg); }
.sys-event-badge {
  font-size: 11px;
  font-weight: 560;
  padding: 1px 6px;
  border-radius: 5px;
  background: var(--surface-2);
  color: var(--text-2);
  border: 1px solid var(--line);
  white-space: nowrap;
  flex-shrink: 0;
}
.sys-event-badge.info { background: var(--accent-soft); color: var(--text); border-color: var(--line); }
.sys-event-badge.warn { background: var(--warn-soft); color: var(--warn); border-color: transparent; }
.sys-event-badge.ok { background: var(--ok-soft); color: var(--ok); border-color: transparent; }
.sys-event-title {
  flex: 1;
  min-width: 0;
  font-size: 12.5px;
  font-weight: 500;
  color: var(--text);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.sys-event-time {
  font-family: var(--mono);
  font-size: 11px;
  color: var(--text-3);
  flex-shrink: 0;
  white-space: nowrap;
}
.sys-event-body {
  padding: 10px 14px 12px;
  border-top: 1px solid var(--line);
  display: flex;
  flex-direction: column;
  gap: 9px;
  font-size: 12.5px;
  color: var(--text);
}
.sys-event-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  font-size: 11.5px;
  color: var(--text-2);
}
.sys-event-kv {
  margin: 0;
  display: grid;
  grid-template-columns: 88px minmax(0, 1fr);
  row-gap: 5px;
  column-gap: 10px;
  font-size: 12px;
}
.sys-event-kv dt { color: var(--text-3); }
.sys-event-kv dd { margin: 0; white-space: pre-wrap; word-break: break-word; color: var(--text); }
.sys-event-body .md-body { font-size: 12.5px; line-height: 1.58; }
.sys-event-body > .log-text { white-space: pre-wrap; font-size: 12.5px; line-height: 1.58; }
.sys-event-raw {
  margin-top: 2px;
}
.sys-event-raw summary {
  font-size: 11.5px;
  color: var(--text-3);
  cursor: pointer;
  user-select: none;
}
.sys-event-raw pre {
  margin: 6px 0 0;
  padding: 9px 11px;
  border-radius: 7px;
  background: var(--bg);
  border: 1px solid var(--line);
  font-family: var(--mono);
  font-size: 11.5px;
  line-height: 1.5;
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 280px;
  overflow-y: auto;
  color: var(--text-2);
}

/* Agent Narrative / Output: BORDERLESS pure typography (AGY / Codex style) */
.log-narrative, .log-output {
  background: transparent;
  border: 0;
  padding: 2px 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.log-output.is-feishu-group {
  align-self: flex-start;
  max-width: 92%;
  padding: 10px 14px;
  border-radius: 12px;
  border-top-left-radius: 4px;
  background: var(--surface-2);
  border: 1px solid var(--line);
  border-left: 3px solid var(--ok);
}
.log-output.is-feishu-group .log-kind-tag {
  color: var(--ok);
  font-weight: 600;
}
.log-output.is-feishu-group.is-pending {
  border-left-color: var(--text-3);
}
.log-output.is-feishu-group.is-pending .log-kind-tag {
  color: var(--text-2);
}
.log-output.is-feishu-group.is-uncertain {
  border-left-color: var(--warn);
}
.log-output.is-feishu-group.is-uncertain .log-kind-tag {
  color: var(--warn);
}
.log-meta-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 11.5px;
  color: var(--text-3);
}
.log-kind-tag { font-weight: 520; color: var(--text-3); }
.narrative-body { font-size: 14px; line-height: 1.7; color: var(--text); }

.turn-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 2px;
  opacity: 0;
  transition: opacity 0.14s ease;
}
.log-narrative:hover .turn-actions,
.log-output:hover .turn-actions,
.log-narrative:focus-within .turn-actions,
.log-output:focus-within .turn-actions { opacity: 1; }
@media (hover: none) { .turn-actions { opacity: 0.85; } }
.turn-act-btn {
  font-size: 12px;
  color: var(--text-3);
  padding: 2px 6px;
  margin-left: -6px;
  border-radius: 5px;
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
.turn-act-btn:hover { background: var(--hover); color: var(--text); }

/* Quiet Collapsible Tool-Call Trace (NO heavy card!) */
.tool-group {
  border: 0;
  background: transparent;
  padding: 0;
}
.tool-group summary {
  list-style: none;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: 100%;
  color: var(--text-3);
  font-size: 12.5px;
  cursor: pointer;
  padding: 2px 0;
  user-select: none;
}
.tool-group summary::-webkit-details-marker { display: none; }
.tool-group summary:hover { color: var(--text-2); }
.tool-sum-left {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.tool-caret { font-size: 10px; transition: transform 0.14s ease; flex-shrink: 0; }
.tool-group[open] .tool-caret { transform: rotate(90deg); }
.tool-sum-label {
  white-space: nowrap;
  flex-shrink: 0;
}
.tool-sum-names {
  color: var(--text-3);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  font-family: var(--mono);
  font-size: 12px;
}
.tool-meta-tag { display: none; }
.tool-list {
  margin: 6px 0 2px 5px;
  padding-left: 12px;
  border-left: 1px solid var(--line);
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.tool-row {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  gap: 8px;
  align-items: baseline;
  font-size: 12px;
}
.tool-badge {
  font-family: var(--mono);
  font-size: 11px;
  color: var(--text-2);
  background: var(--code-bg);
  padding: 0 5px;
  border-radius: 4px;
}
.tool-desc { color: var(--text-2); font-family: var(--mono); word-break: break-all; }
.tool-time { color: var(--text-3); font-family: var(--mono); font-size: 11px; }

.log-alert {
  padding: 10px 12px;
  border-radius: 9px;
  border: 1px solid var(--line-strong);
  border-left: 3px solid var(--warn);
  background: var(--surface);
  font-size: 12.5px;
}
.log-alert.blocker { border-left-color: var(--err); }
.log-phase { font-size: 12px; color: var(--text-3); padding: 2px 0; }
.log-text { white-space: pre-wrap; word-break: break-word; }

/* Markdown Typography & Ergonomic Prose Measure (cards widen to 980px; long prose holds 68ch) */
.md-body > p,
.md-body > ul,
.md-body > ol,
.md-body > blockquote,
.narrative-body > .log-text,
.decision-sbar-text,
.decision-context-text,
.decision-callout-text,
.kv-source-body,
.prose-dd {
  max-width: var(--prose-measure);
}
.artifact-sheet-body .md-body > p,
.artifact-sheet-body .md-body > ul,
.artifact-sheet-body .md-body > ol,
.artifact-sheet-body .md-body > blockquote,
.right-inspector .md-body > p,
.right-inspector .md-body > ul,
.right-inspector .md-body > ol {
  max-width: none;
}
.md-body p { margin: 0 0 10px; }
.md-body p:last-child { margin-bottom: 0; }
.md-body ul, .md-body ol { margin: 4px 0 10px; padding-left: 20px; }
.md-body li { margin: 3px 0; }
.md-body code {
  font-family: var(--mono);
  font-size: 0.9em;
  padding: 1px 5px;
  border-radius: 5px;
  background: var(--code-bg);
}
.md-body pre {
  margin: 8px 0;
  padding: 11px 13px;
  border-radius: 9px;
  background: var(--surface);
  border: 1px solid var(--line);
  overflow-x: auto;
  font-family: var(--mono);
  font-size: 12px;
  line-height: 1.6;
}
.md-body pre code { background: transparent; padding: 0; }
.md-h { margin: 14px 0 6px; font-weight: 620; color: var(--text); }

/* ==================== Business Overview (Clean Borderless Reading) ==================== */
.overview-stack { display: flex; flex-direction: column; gap: 20px; }
.delivery-section {
  padding: 14px 16px;
  border-radius: 11px;
  border: 1px solid var(--line-strong);
  background: var(--surface);
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.delivery-head {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 4px;
}
.delivery-head-title {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--text-3);
  white-space: nowrap;
}
.delivery-goal { font-size: 13.5px; font-weight: 560; line-height: 1.5; color: var(--text); }
.delivery-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
}
.metric-card {
  padding: 8px 11px;
  border-radius: 8px;
  background: var(--bg);
  border: 1px solid var(--line);
  min-width: 0;
}
.metric-label { font-size: 11px; color: var(--text-3); }
.metric-value { font-size: 13px; font-weight: 600; line-height: 1.4; margin-top: 2px; word-break: break-word; }
.metric-sub, .metric-state-tag { font-size: 11px; color: var(--text-2); margin-top: 2px; line-height: 1.4; }
.caveat-banner {
  padding: 8px 10px;
  border-radius: 7px;
  background: var(--warn-soft);
  color: var(--warn);
  font-size: 12px;
}

.biz-section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding-bottom: 6px;
  border-bottom: 1px solid var(--line);
  font-size: 12px;
  font-weight: 580;
  color: var(--text-3);
}
.biz-section-hint { display: none; }
.biz-worker-list { display: flex; flex-direction: column; gap: 16px; }
.biz-worker-card {
  border: 0;
  background: transparent;
  padding: 0 0 16px;
  border-bottom: 1px solid var(--line);
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.biz-worker-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.biz-worker-head-left { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; min-width: 0; }
.biz-worker-head-actions { display: flex; align-items: center; gap: 6px; }
.biz-worker-title { font-size: 13.5px; font-weight: 600; color: var(--text); }
.biz-worker-role { font-size: 12px; color: var(--text-2); }
.biz-worker-body { display: flex; flex-direction: column; gap: 10px; }
.structured-block-list { display: flex; flex-direction: column; gap: 10px; }
.structured-block {
  padding: 2px 0 2px 12px;
  border-left: 2px solid var(--line-strong);
  background: transparent;
  border-radius: 0;
}
.structured-block.emphasis-conclusion,
.structured-block.emphasis-warning { border-left-color: var(--warn); }
.structured-block-title { font-size: 12px; font-weight: 620; color: var(--text-2); margin-bottom: 3px; }
.biz-worker-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.biz-worker-foot-left { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.worker-log-btn, .worker-expand-btn {
  height: 27px;
  padding: 0 10px;
  border-radius: 7px;
  border: 1px solid var(--line-strong);
  background: var(--surface);
  color: var(--text);
  font-size: 12px;
}
.worker-log-btn:hover, .worker-expand-btn:hover { background: var(--hover); }

.overview-disclosure-group { display: flex; flex-direction: column; gap: 4px; }
.overview-disclosure {
  border-top: 1px solid var(--line);
  padding-top: 6px;
}
.overview-disclosure summary {
  list-style: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 4px 0;
  cursor: pointer;
  font-size: 12px;
  color: var(--text-2);
}
.overview-disclosure summary::-webkit-details-marker { display: none; }
.disclosure-sum-left { display: inline-flex; align-items: center; gap: 6px; }
.disclosure-caret { font-size: 10px; color: var(--text-3); }
.disclosure-sum-hint { color: var(--text-3); font-size: 11.5px; }
.overview-disclosure-body { padding: 8px 0; }
.kv-card {
  padding: 12px 14px;
  border-radius: 9px;
  border: 1px solid var(--line);
  background: var(--surface);
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.kv-card-title { font-size: 12px; font-weight: 600; color: var(--text-2); }
.kv-source-body { font-size: 12.5px; color: var(--text); white-space: pre-wrap; word-break: break-word; line-height: 1.6; }
.kv-note { font-size: 12px; color: var(--text-3); }
.raw-state-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 8px; }
.raw-state-box { padding: 8px 10px; border-radius: 7px; border: 1px solid var(--line); background: var(--bg); font-size: 12px; }

.decision-stack, .decision-history-list { display: flex; flex-direction: column; gap: 14px; }
.decision-card {
  border-radius: 12px;
  border: 1px solid var(--line-strong);
  background: var(--surface);
  overflow: visible;
}
.decision-card > :first-child {
  border-top-left-radius: 11px;
  border-top-right-radius: 11px;
}
.decision-card > :last-child {
  border-bottom-left-radius: 11px;
  border-bottom-right-radius: 11px;
}
.decision-card.is-conflict {
  border-color: var(--warn-border);
}
.decision-card-head {
  padding: 10px 14px;
  border-bottom: 1px solid var(--line);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.decision-head-left { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.status-badge.conflict-badge {
  background: var(--warn-soft);
  color: var(--warn);
  border-color: var(--warn-border);
  font-weight: 620;
}
.urgent-decision.is-conflict {
  border-left: 3px solid var(--warn-dot);
}
.decision-card-body { padding: 14px 16px; display: flex; flex-direction: column; gap: 12px; }
.decision-title { margin: 0; font-size: 15.5px; font-weight: 640; line-height: 1.45; }

.decision-context-strip {
  padding: 9px 12px;
  border-radius: 8px;
  background: var(--surface-2);
  border: 1px solid var(--line);
  display: flex;
  flex-direction: column;
  gap: 7px;
}
.decision-context-text {
  font-size: 12.5px;
  line-height: 1.55;
  color: var(--text-2);
}
.decision-context-links {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.decision-source-inline {
  border-top: 1px dashed var(--line);
  padding-top: 6px;
}
.decision-source-summary {
  list-style: none;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  cursor: pointer;
  font-size: 12px;
  font-weight: 560;
  color: var(--text-2);
}
.decision-source-summary::-webkit-details-marker { display: none; }
.decision-source-inline[open] .decision-source-summary .disclosure-caret {
  transform: rotate(90deg);
}
.decision-source-body {
  margin-top: 8px;
  padding: 8px 10px;
  border-radius: 7px;
  background: var(--bg);
  border: 1px solid var(--line);
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.decision-sbar-section {
  padding: 11px 12px;
  border-radius: 10px;
  border: 1px solid var(--line);
  background: var(--bg);
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.decision-sbar-head {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.decision-sbar-head.has-meta {
  justify-content: space-between;
}
.decision-sbar-head-left {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.decision-sbar-badge {
  display: inline-flex;
  align-items: center;
  padding: 1px 7px;
  border-radius: 5px;
  font-size: 11px;
  font-weight: 650;
  letter-spacing: 0.01em;
}
.decision-sbar-badge.tone-s { background: var(--info-soft); color: var(--info); }
.decision-sbar-badge.tone-b { background: var(--warn-soft); color: var(--warn); }
.decision-sbar-badge.tone-a { background: var(--accent-soft); color: var(--text); }
.decision-sbar-badge.tone-r { background: var(--ok-soft); color: var(--ok); }
.decision-sbar-title {
  font-size: 13px;
  font-weight: 620;
  color: var(--text);
}
.decision-sbar-text {
  margin: 0;
  font-size: 13px;
  line-height: 1.6;
  color: var(--text);
}
.decision-cues-wrap {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.decision-cue-list {
  margin: 0;
  padding-left: 18px;
  display: flex;
  flex-direction: column;
  gap: 3px;
  font-size: 12.5px;
  line-height: 1.5;
  color: var(--text-2);
}
.decision-legacy-md { font-size: 12.5px; }

.decision-contrast-scenario,
.decision-contrast-divergence,
.decision-ibis-issue {
  padding: 7px 10px;
  border-radius: 7px;
  background: var(--surface-2);
  font-size: 12.5px;
  line-height: 1.5;
  color: var(--text);
}
.decision-contrast-divergence {
  background: var(--warn-soft);
  border: 1px solid var(--warn-border);
}
.decision-contrast-kicker {
  font-weight: 640;
  color: var(--text-2);
  margin-right: 4px;
}
.decision-contrast-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
}
.decision-contrast-col {
  padding: 9px 10px;
  border-radius: 8px;
  border: 1px solid var(--line);
  background: var(--surface);
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.decision-contrast-col.is-current { border-left: 3px solid var(--text-3); }
.decision-contrast-col.is-expected { border-left: 3px solid var(--warn-dot); }
.decision-contrast-col-label {
  font-size: 11px;
  font-weight: 650;
  color: var(--text-3);
}
.decision-contrast-col-body {
  font-size: 12.5px;
  line-height: 1.55;
  color: var(--text);
}

.decision-snapshot-pill {
  font-family: var(--mono);
  font-size: 11px;
  padding: 2px 7px;
  border-radius: 999px;
  background: var(--surface-2);
  border: 1px solid var(--line);
  color: var(--text-2);
}
.decision-ibis-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
}
.decision-ibis-grid.is-single {
  grid-template-columns: minmax(0, 1fr);
}
.decision-ibis-card {
  padding: 9px 11px;
  border-radius: 8px;
  border: 1px solid var(--line);
  background: var(--surface);
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.decision-ibis-label { font-size: 13px; font-weight: 620; color: var(--text); }
.decision-ibis-stance { font-size: 12px; color: var(--text-2); line-height: 1.5; }
.decision-evidence-group { display: flex; flex-direction: column; gap: 3px; }
.decision-evidence-kicker { font-size: 11px; font-weight: 620; }
.decision-evidence-kicker.is-pro { color: var(--ok); }
.decision-evidence-kicker.is-con { color: var(--warn); }
.decision-evidence-list {
  margin: 0;
  padding-left: 16px;
  display: flex;
  flex-direction: column;
  gap: 2px;
  font-size: 12px;
  line-height: 1.45;
  color: var(--text);
}
.decision-unverified-box {
  padding: 8px 10px;
  border-radius: 7px;
  border: 1px dashed var(--line-strong);
  background: var(--surface);
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.decision-unverified-list {
  margin: 0;
  padding-left: 16px;
  font-size: 12px;
  line-height: 1.5;
  color: var(--text-2);
}
.decision-unverified-empty { font-size: 12px; color: var(--text-3); }

.decision-forcing-notice {
  padding: 8px 10px;
  border-radius: 7px;
  background: var(--surface-2);
  border: 1px solid var(--line-strong);
  font-size: 12px;
  line-height: 1.5;
  color: var(--text-2);
}
.decision-consequence-grid {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin-top: 4px;
}
.decision-consequence-row {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  gap: 6px;
  align-items: baseline;
  font-size: 12px;
  line-height: 1.45;
}
.decision-consequence-tag {
  padding: 1px 5px;
  border-radius: 4px;
  font-size: 10.5px;
  font-weight: 620;
  white-space: nowrap;
}
.decision-consequence-tag.is-biz { background: var(--info-soft); color: var(--info); }
.decision-consequence-tag.is-eng { background: var(--surface-2); color: var(--text-2); border: 1px solid var(--line); }
.decision-consequence-text { color: var(--text-2); word-break: break-word; }

.decision-rec-disclosure,
.decision-audit-drawer {
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--surface-2);
  overflow: hidden;
}
.decision-rec-summary,
.decision-audit-summary {
  list-style: none;
  padding: 8px 11px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  cursor: pointer;
  font-size: 12px;
  font-weight: 580;
  color: var(--text-2);
}
.decision-rec-summary::-webkit-details-marker,
.decision-audit-summary::-webkit-details-marker { display: none; }
.decision-rec-disclosure[open] .disclosure-caret,
.decision-audit-drawer[open] .disclosure-caret {
  transform: rotate(90deg);
}
.decision-audit-summary-left {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.decision-audit-tag {
  font-size: 10.5px;
  font-weight: 540;
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--bg);
  border: 1px solid var(--line);
  color: var(--text-3);
}
.decision-audit-badges {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}
.decision-rec-body,
.decision-audit-body {
  padding: 10px 12px;
  border-top: 1px solid var(--line);
  background: var(--bg);
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.decision-rec-picked {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--text);
}
.decision-audit-sub {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.decision-audit-esc-row {
  display: flex;
  align-items: baseline;
  gap: 8px;
  flex-wrap: wrap;
}
.decision-clue-row {
  display: grid;
  grid-template-columns: 82px minmax(0, 1fr);
  gap: 8px;
  align-items: start;
}
.decision-clue-label { font-size: 11.5px; color: var(--text-3); padding-top: 2px; }
.decision-clue-chips { display: flex; flex-wrap: wrap; gap: 5px; }
.decision-clue-chip {
  font-size: 11.5px;
  padding: 1px 6px;
  border-radius: 4px;
  background: var(--code-bg);
  border: 1px solid var(--line);
  color: var(--text);
}
.decision-callout-text { font-size: 12.5px; line-height: 1.55; color: var(--text); }
.decision-facts-grid {
  margin: 0;
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
  gap: 8px 14px;
  padding: 9px 12px;
  border-radius: 8px;
  background: var(--surface-2);
  border: 1px solid var(--line);
}
.decision-fact-item { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.decision-fact-label { font-size: 11px; color: var(--text-3); font-weight: 560; }
.decision-fact-value { margin: 0; font-size: 12.5px; color: var(--text); word-break: break-word; }
.decision-fact-value.mono { font-family: var(--mono); font-size: 12px; }
.decision-fact-value.tone-ok { color: var(--ok); }
.decision-fact-value.tone-warn { color: var(--warn); }
.decision-fact-value.tone-err { color: var(--err); }
.decision-fact-value.tone-info { color: var(--text-2); }
.decision-tagged-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.decision-tagged-list > li {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  gap: 8px;
  align-items: baseline;
  font-size: 12.5px;
  line-height: 1.5;
}
.decision-tag {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 56px;
  padding: 1px 6px;
  border-radius: 4px;
  font-size: 11px;
  font-weight: 600;
  background: var(--surface-2);
  color: var(--text-2);
  border: 1px solid var(--line);
  white-space: nowrap;
}
.decision-tag.verify-pass { background: var(--ok-soft); color: var(--ok); border-color: transparent; }
.decision-tag.verify-fail { background: var(--err-soft); color: var(--err); border-color: transparent; }
.decision-tag.verify-warn { background: var(--warn-soft); color: var(--warn); border-color: transparent; }
.decision-tag.verify-skip,
.decision-tag.verify-pending { background: var(--surface-2); color: var(--text-3); border-color: var(--line); }
.decision-tag.kind-side_effect,
.decision-tag.kind-blocker,
.decision-tag.high { background: var(--err-soft); color: var(--err); border-color: transparent; }
.decision-tag.kind-risk,
.decision-tag.kind-open_question { background: var(--warn-soft); color: var(--warn); border-color: transparent; }
.decision-tag-text { min-width: 0; color: var(--text); word-break: break-word; }
.decision-verify-detail { color: var(--text-2); margin-left: 4px; }
.decision-block { display: flex; flex-direction: column; gap: 6px; }
.decision-block.rec { padding: 9px 12px; border-radius: 8px; background: var(--accent-soft); }
.decision-block-kicker { font-size: 11.5px; font-weight: 600; color: var(--text-3); }
.decision-option-list { display: flex; flex-direction: column; gap: 6px; }
.decision-option-card {
  width: 100%;
  text-align: left;
  padding: 10px 12px;
  border-radius: 9px;
  border: 1px solid var(--line);
  background: var(--bg);
  display: flex;
  align-items: flex-start;
  gap: 10px;
}
.decision-option-card:hover:not(:disabled) { border-color: var(--line-strong); background: var(--hover); }
.decision-option-card.selected { border-color: var(--text-2); background: var(--active); }
.decision-option-radio {
  width: 15px;
  height: 15px;
  border-radius: 999px;
  border: 1.5px solid var(--text-3);
  margin-top: 2px;
  flex-shrink: 0;
}
.decision-option-card.selected .decision-option-radio {
  border-color: var(--accent);
  background: var(--accent);
  box-shadow: inset 0 0 0 3px var(--bg);
}
.decision-option-text { display: flex; flex-direction: column; gap: 2px; }
.decision-option-title-row { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.decision-option-title { font-size: 13px; font-weight: 560; }
.decision-option-desc { font-size: 12px; color: var(--text-2); }
.decision-artifacts { display: flex; flex-wrap: wrap; gap: 6px; }
.decision-receipt-box {
  padding: 10px 12px;
  border-radius: 8px;
  background: var(--ok-soft);
  color: var(--text);
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 12.5px;
}
.decision-receipt-box.closed-muted { background: var(--surface-2); }
.decision-action-bar {
  padding: 12px 16px;
  border-top: 1px solid var(--line);
  display: flex;
  flex-direction: column;
  gap: 10px;
  background: var(--sidebar);
}
.decision-note-input {
  width: 100%;
  min-height: 60px;
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid var(--line);
  background: var(--bg);
  resize: vertical;
  font-size: 12.5px;
  outline: none;
}
.decision-note-input:focus { border-color: var(--line-strong); }
.decision-action-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}
.decision-selected-hint {
  font-size: 12px;
  color: var(--text-2);
  min-width: 0;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.decision-action-row { display: flex; justify-content: flex-end; gap: 8px; flex-wrap: wrap; margin-left: auto; }
.decision-btn {
  height: 31px;
  padding: 0 12px;
  border-radius: 7px;
  border: 1px solid var(--line-strong);
  background: var(--surface);
  color: var(--text);
  font-size: 12.5px;
  font-weight: 520;
}
.decision-btn:hover:not(:disabled) { background: var(--hover); }
.decision-btn.primary { background: var(--accent); border-color: var(--accent); color: var(--accent-fg); }
.decision-btn.danger { background: var(--err-soft); color: var(--err); border-color: transparent; }
.decision-btn.danger:hover:not(:disabled) { background: var(--err); color: #fff; }

/* ==================== History / Diagnostics / Metadata ==================== */
.msg-item, .diag-item {
  padding: 10px 12px;
  border-bottom: 1px solid var(--line);
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.msg-head { display: flex; align-items: center; justify-content: space-between; font-size: 12px; color: var(--text-3); }
.msg-body { font-size: 13px; white-space: pre-wrap; word-break: break-word; }
.attachment-list { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 6px; align-items: flex-start; }
.att-thumb-btn {
  display: inline-flex;
  flex-direction: column;
  align-items: stretch;
  gap: 3px;
  padding: 4px;
  border-radius: 8px;
  border: 1px solid var(--line);
  background: var(--surface);
  color: var(--text-2);
  cursor: pointer;
  max-width: 176px;
  text-align: left;
  transition: border-color 0.15s ease, box-shadow 0.15s ease;
}
.att-thumb-btn:hover { border-color: var(--line-strong); box-shadow: var(--shadow-sm, 0 1px 3px rgba(0, 0, 0, 0.08)); }
.att-thumb-img {
  width: 166px;
  height: 108px;
  object-fit: cover;
  border-radius: 5px;
  background: var(--code-bg);
  display: block;
}
.att-thumb-meta {
  font-size: 11px;
  color: var(--text-3);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ref-pill.is-clickable { cursor: pointer; }
.ref-pill.is-clickable:hover { border-color: var(--line-strong); }
.artifact-image-wrap { display: flex; flex-direction: column; gap: 10px; }
.artifact-image-bar { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; font-size: 12px; color: var(--text-3); }
.artifact-image-full { max-width: 100%; height: auto; object-fit: contain; border-radius: 6px; border: 1px solid var(--line); background: var(--code-bg); display: block; }
.meta-dl {
  margin: 0;
  display: grid;
  grid-template-columns: 120px minmax(0, 1fr);
  row-gap: 8px;
  column-gap: 10px;
  font-size: 12.5px;
}
.meta-dl dt { color: var(--text-3); }
.meta-dl dd { margin: 0; word-break: break-word; }
.meta-code { font-family: var(--mono); font-size: 12px; background: var(--code-bg); padding: 1px 5px; border-radius: 4px; }
.prose-dd { white-space: pre-wrap; line-height: 1.55; }

.jump-latest-btn {
  position: absolute;
  bottom: 12px;
  left: 50%;
  transform: translateX(-50%);
  height: 30px;
  padding: 0 12px;
  border-radius: 999px;
  border: 1px solid var(--line-strong);
  background: var(--surface);
  color: var(--text);
  font-size: 12px;
  box-shadow: var(--shadow-md);
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.jump-latest-count { background: var(--accent); color: var(--accent-fg); padding: 0 6px; border-radius: 999px; font-size: 11px; }

/* ==================== Bottom Floating Composer (AGY / Codex) ==================== */
.composer-wrap {
  flex-shrink: 0;
  padding: 6px 18px 10px;
  background: var(--bg);
}
.composer-box {
  max-width: var(--center-content-max);
  margin: 0 auto;
  border-radius: 16px;
  border: 1px solid var(--line-strong);
  background: var(--composer);
  padding: 10px 12px 8px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.composer-box:focus-within { border-color: var(--text-3); }
.composer-input {
  width: 100%;
  min-height: 24px;
  max-height: 140px;
  resize: none;
  border: 0;
  background: transparent;
  outline: none;
  font-size: 13.5px;
  line-height: 1.5;
  padding: 0 2px;
}
.composer-input::placeholder { color: var(--text-3); }
.composer-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: nowrap;
  min-width: 0;
}
.composer-left {
  flex: 1;
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: nowrap;
  min-width: 0;
  overflow: hidden;
}
.composer-target {
  max-width: 170px;
  min-width: 92px;
  flex-shrink: 1;
}
.composer-identity {
  font-size: 11.5px;
  color: var(--text-3);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  min-width: 0;
}
.composer-send-btn {
  width: 28px;
  height: 28px;
  border-radius: 999px;
  background: var(--accent);
  color: var(--accent-fg);
  display: grid;
  place-items: center;
  font-size: 14px;
  font-weight: 700;
  flex-shrink: 0;
}
.composer-readonly-bar {
  max-width: var(--center-content-max);
  margin: 0 auto;
  min-height: 38px;
  padding: 6px 14px;
  border-radius: 11px;
  border: 1px solid var(--line);
  background: var(--composer);
  color: var(--text-3);
  font-size: 12px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}

.drawer-trust-slot { display: inline-flex; align-items: center; flex-shrink: 0; }
.trust-dial-wrap { display: inline-flex; align-items: center; gap: 5px; }
.trust-dial-label, .trust-source-tag { display: none; }
.trust-dial {
  display: inline-flex;
  padding: 2px;
  border-radius: 7px;
  background: var(--hover);
  border: 1px solid var(--line);
  gap: 1px;
}
.trust-seg-btn {
  padding: 1px 7px;
  border-radius: 5px;
  font-size: 11.5px;
  color: var(--text-2);
}
.trust-seg-btn:hover:not(:disabled) { color: var(--text); }
.trust-seg-btn.active {
  background: var(--bg);
  color: var(--text);
  font-weight: 580;
  box-shadow: var(--shadow-sm);
}

.drawer-footer {
  height: 28px;
  flex-shrink: 0;
  padding: 0 18px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 11px;
  color: var(--text-3);
}

/* ==================== Right Inspector: File / Side Thread / Info ==================== */
.right-inspector {
  width: var(--right-inspector-width);
  flex-shrink: 0;
  background: var(--sidebar);
  display: flex;
  flex-direction: column;
  min-height: 0;
  z-index: 30;
}
.right-inspector.closed { display: none; }
.right-inspector.snap-collapse-preview { opacity: 0.45; }
.right-inspector.floating {
  position: absolute;
  right: 0;
  top: 0;
  bottom: 0;
  width: min(400px, 94vw);
  border-left: 1px solid var(--line-strong);
  box-shadow: var(--shadow-lg);
}
.right-insp-head {
  height: 48px;
  flex-shrink: 0;
  padding: 0 10px 0 12px;
  border-bottom: 1px solid var(--line);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.right-insp-tabs {
  display: inline-flex;
  padding: 2px;
  border-radius: 7px;
  background: var(--hover);
  gap: 2px;
}
.rinsp-tab {
  height: 24px;
  padding: 0 10px;
  border-radius: 5px;
  font-size: 12px;
  color: var(--text-2);
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
.rinsp-tab:hover { color: var(--text); }
.rinsp-tab.active {
  background: var(--bg);
  color: var(--text);
  font-weight: 560;
  box-shadow: var(--shadow-sm);
}
.right-insp-panel {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
.rinsp-empty {
  margin: auto;
  padding: 24px;
  text-align: center;
  font-size: 12.5px;
  color: var(--text-3);
  line-height: 1.65;
  max-width: 280px;
}

/* Artifact Sheet docked cleanly inside Right Inspector (no overlay blocking chat!) */
.artifact-sheet {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  background: var(--sidebar);
}
/* Overlay mode inside Focus detail column so preview covers long decision cards */
.focus-detail-col > .artifact-sheet,
.artifact-sheet.is-overlay {
  position: absolute;
  inset: 0;
  z-index: 20;
  background: var(--bg);
  box-shadow: var(--shadow-lg);
}
.artifact-sheet-head {
  padding: 10px 12px;
  border-bottom: 1px solid var(--line);
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
  flex-shrink: 0;
}
.artifact-sheet-title-wrap { min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.artifact-sheet-kicker { font-size: 11px; color: var(--text-3); }
.artifact-sheet-title { font-size: 12.5px; word-break: break-all; }
.artifact-sheet-actions { display: flex; gap: 4px; flex-shrink: 0; }
.artifact-sheet-path {
  padding: 6px 12px;
  font-size: 11px;
  color: var(--text-3);
  border-bottom: 1px solid var(--line);
  word-break: break-all;
  background: var(--bg);
}
.artifact-sheet-body {
  padding: 14px;
  font-size: 12.5px;
}
.artifact-sheet-body > * { max-width: none; }

/* Side Thread Panel */
.side-anchor-bar {
  padding: 8px 12px;
  border-bottom: 1px solid var(--line);
  background: var(--bg);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  font-size: 12px;
  color: var(--text-2);
  flex-shrink: 0;
}
.side-anchor-label {
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.side-anchor-actions { display: flex; align-items: center; gap: 4px; flex-shrink: 0; }
.side-messages {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 14px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.side-msg-user {
  align-self: flex-end;
  max-width: 88%;
  padding: 8px 11px;
  border-radius: 12px;
  border-bottom-right-radius: 4px;
  background: var(--user-bubble);
  font-size: 13px;
  line-height: 1.55;
  white-space: pre-wrap;
  word-break: break-word;
}
.side-msg-agent {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 13px;
  line-height: 1.6;
}
.side-status-line {
  font-size: 12px;
  color: var(--text-3);
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.side-status-line.err { color: var(--err); }
.side-composer-wrap {
  padding: 8px 12px 12px;
  border-top: 1px solid var(--line);
  flex-shrink: 0;
}
.side-input-box {
  border-radius: 12px;
  border: 1px solid var(--line-strong);
  background: var(--bg);
  padding: 7px 9px;
  display: flex;
  align-items: flex-end;
  gap: 6px;
}
.side-input-box:focus-within { border-color: var(--text-3); }
.side-input {
  flex: 1;
  min-height: 22px;
  max-height: 100px;
  resize: none;
  border: 0;
  background: transparent;
  outline: none;
  font-size: 12.5px;
  line-height: 1.45;
}
.side-send-btn {
  width: 24px;
  height: 24px;
  border-radius: 999px;
  background: var(--accent);
  color: var(--accent-fg);
  display: grid;
  place-items: center;
  font-size: 12px;
  font-weight: 700;
  flex-shrink: 0;
}
.side-ro-hint { text-align: center; font-size: 12px; color: var(--text-3); padding: 4px 0; }

/* Info Panel */
.rinsp-panel-info {
  padding: 16px;
  overflow-y: auto;
  gap: 18px;
}
.info-section { display: flex; flex-direction: column; gap: 8px; }
.info-section-title { font-size: 11.5px; font-weight: 600; color: var(--text-3); }
.crumb-trail, .drawer-meta-strip { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
.crumb-link { font-size: 12px; color: var(--text-2); text-decoration: underline; text-underline-offset: 2px; }
.member-switcher { display: flex; flex-direction: column; gap: 6px; }
.member-switcher-label { display: none; }
.member-chip {
  width: 100%;
  padding: 7px 9px;
  border-radius: 7px;
  border: 1px solid var(--line);
  background: var(--bg);
  display: flex;
  align-items: center;
  gap: 7px;
  font-size: 12px;
  text-align: left;
}
.member-chip:hover { border-color: var(--line-strong); }
.member-chip.active { background: var(--active); border-color: var(--line-strong); }

/* ==================== Focus Inbox Triage View ==================== */
.focus-inbox-pane {
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  overflow: hidden;
  background: var(--bg);
}
.focus-grid { flex: 1; min-height: 0; display: flex; overflow: hidden; }
.focus-queue-col {
  width: 100%;
  flex: 1;
  background: var(--sidebar);
  display: flex;
  flex-direction: column;
  min-height: 0;
}
.focus-queue-col.collapsed { display: none; }
.focus-queue-col.snap-collapse-preview { opacity: 0.45; }
.focus-queue-col.narrow-fallback {
  width: 100%;
}
.focus-queue-head {
  height: 44px;
  flex-shrink: 0;
  padding: 0 10px 0 14px;
  border-bottom: 1px solid var(--line);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 12.5px;
  font-weight: 580;
}
.focus-queue-head-left {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.focus-queue-head-actions {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}
.focus-queue-list { flex: 1; overflow-y: auto; padding: 8px; display: flex; flex-direction: column; gap: 4px; }
.focus-queue-item {
  width: 100%;
  text-align: left;
  padding: 9px 10px;
  border-radius: 8px;
  border: 1px solid transparent;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.focus-queue-item:hover { background: var(--hover); }
.focus-queue-item.active { background: var(--bg); border-color: var(--line-strong); }
.focus-detail-col { flex: 1; min-width: 0; min-height: 0; display: flex; flex-direction: column; position: relative; overflow: hidden; }
.focus-detail-scroll { flex: 1; overflow-y: auto; padding: 20px 24px; }
.focus-detail-scroll > * { max-width: var(--center-content-max); margin: 0 auto 14px; }
.focus-detail-top { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
.focus-empty-zero {
  margin: auto;
  max-width: 520px;
  width: calc(100% - 32px);
  text-align: center;
  padding: 28px 24px;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 12px;
}
.focus-zero-badge { padding: 3px 10px; border-radius: 999px; background: var(--ok-soft); color: var(--ok); font-size: 12px; font-weight: 580; }
.focus-zero-title { margin: 0; font-size: 18px; font-weight: 640; letter-spacing: -0.02em; }
.focus-zero-sub { margin: 0; font-size: 13px; color: var(--text-2); line-height: 1.6; }
.focus-zero-pulse {
  width: 100%;
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 8px;
  margin: 4px 0 6px;
}
.focus-pulse-card {
  border: 1px solid var(--line);
  background: var(--sidebar);
  border-radius: 10px;
  padding: 12px 10px;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 2px;
}
.focus-pulse-num { font-size: 20px; font-weight: 660; line-height: 1.2; color: var(--text); }
.focus-pulse-label { font-size: 11.5px; color: var(--text-3); }
.approval-tech-details {
  margin-top: 8px;
  font-size: 12px;
  color: var(--text-3);
}
.approval-tech-details summary {
  cursor: pointer;
  display: inline-block;
}
.approval-tech-details code {
  display: inline-block;
  margin-top: 6px;
  padding: 3px 7px;
  border-radius: 5px;
  background: var(--code-bg);
  color: var(--text-2);
}

/* ==================== Popover, Command Palette, Intake Modal, Toast ==================== */
.popover {
  position: fixed;
  top: 54px;
  right: 14px;
  left: auto;
  bottom: auto;
  width: min(380px, calc(100vw - 24px));
  padding: 14px 16px;
  border-radius: 12px;
  border: 1px solid var(--line-strong);
  background: var(--surface);
  box-shadow: var(--shadow-lg);
  z-index: 60;
}
.popover h4 { margin: 0 0 10px; display: flex; align-items: center; justify-content: space-between; font-size: 13px; }
.popover-note { margin: 10px 0 6px; font-size: 12px; color: var(--text-2); }
.popover-path { display: block; font-size: 11px; color: var(--text-3); word-break: break-all; }

.modal-backdrop {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.5);
  backdrop-filter: blur(4px);
  display: grid;
  place-items: center;
  padding: 16px;
  z-index: 70;
}
.cmd-backdrop { place-items: start center; padding-top: 12vh; }
.cmd-palette {
  width: min(540px, calc(100vw - 24px));
  border-radius: 12px;
  border: 1px solid var(--line-strong);
  background: var(--surface);
  box-shadow: var(--shadow-lg);
  overflow: hidden;
}
.cmd-palette-input {
  width: 100%;
  padding: 13px 16px;
  border: 0;
  border-bottom: 1px solid var(--line);
  background: transparent;
  font-size: 14px;
  outline: none;
}
.cmd-palette-list { max-height: 320px; overflow-y: auto; padding: 6px; }
.cmd-row {
  width: 100%;
  padding: 8px 10px;
  border-radius: 7px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  text-align: left;
  font-size: 13px;
}
.cmd-row:hover { background: var(--hover); }
.cmd-row-title { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.cmd-row-hint { font-size: 11.5px; color: var(--text-3); flex-shrink: 0; }

.intake-modal {
  width: min(1220px, calc(100vw - 24px));
  height: min(860px, calc(100vh - 28px));
  border-radius: 14px;
  border: 1px solid var(--line-strong);
  background: var(--surface);
  box-shadow: var(--shadow-lg);
  display: flex;
  flex-direction: column;
  overflow: hidden;
  position: relative;
}
.intake-modal-head {
  padding: 13px 18px;
  border-bottom: 1px solid var(--line);
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  flex-shrink: 0;
}
.intake-modal-title-group { display: flex; flex-direction: column; gap: 5px; min-width: 0; }
.intake-modal-title-row { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; }
.intake-modal-title { margin: 0; font-size: 15px; font-weight: 660; letter-spacing: -0.015em; }
.intake-modal-sub {
  margin: 0;
  font-size: 12px;
  color: var(--text-2);
  display: flex;
  align-items: center;
  gap: 7px;
  flex-wrap: wrap;
}
.intake-ratchet-tag {
  display: inline-flex;
  align-items: center;
  padding: 1px 6px;
  border-radius: 5px;
  background: var(--warn-soft);
  color: var(--warn);
  font-size: 11px;
  font-weight: 600;
  flex-shrink: 0;
}
.intake-modal-head-actions { display: flex; align-items: center; gap: 8px; flex-shrink: 0; }
.intake-access-pill,
.intake-poll-pill,
.intake-dirty-pill,
.intake-sync-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11px;
  font-weight: 560;
  padding: 2px 8px;
  border-radius: 999px;
  background: var(--surface-2);
  color: var(--text-2);
  border: 1px solid var(--line);
  white-space: nowrap;
}
.intake-access-pill.ok { background: var(--ok-soft); color: var(--ok); border-color: var(--ok-border); }
.intake-access-pill.readonly,
.intake-access-pill.warn,
.intake-dirty-pill { background: var(--warn-soft); color: var(--warn); border-color: var(--warn-border); }
.intake-sync-pill { background: var(--info-soft); color: var(--info); border-color: var(--info-border); }

/* Unified semantic banner tokens */
.intake-banner {
  padding: 8px 18px;
  font-size: 12px;
  border-bottom: 1px solid var(--line);
  background: var(--info-soft);
  color: var(--info);
  flex-shrink: 0;
}
.intake-banner.ok { background: var(--ok-soft); color: var(--ok); border-bottom-color: var(--ok-border); }
.intake-banner.info { background: var(--info-soft); color: var(--info); border-bottom-color: var(--info-border); }
.intake-banner.warn { background: var(--warn-soft); color: var(--warn); border-bottom-color: var(--warn-border); }
.intake-banner.err { background: var(--err-soft); color: var(--err); border-bottom-color: var(--err-border); }

.intake-modal-tabbar {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 7px 18px;
  border-bottom: 1px solid var(--line);
  background: var(--sidebar);
  flex-shrink: 0;
}
.intake-modal-tab {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 11px;
  border-radius: 7px;
  font-size: 12.5px;
  font-weight: 560;
  color: var(--text-2);
  border: 1px solid transparent;
}
.intake-modal-tab:hover { background: var(--hover); color: var(--text); }
.intake-modal-tab.active {
  background: var(--bg);
  color: var(--text);
  border-color: var(--line-strong);
  box-shadow: var(--shadow-sm);
  font-weight: 620;
}
.intake-tab-dot {
  width: 6px;
  height: 6px;
  border-radius: 999px;
  background: var(--warn-dot);
}
.intake-tab-pane { display: flex; flex-direction: column; gap: 12px; min-height: 0; }
.intake-delivery-editor { display: flex; flex-direction: column; gap: 12px; }
.delivery-policy-card {
  border: 1px solid var(--line-strong);
  border-radius: 10px;
  background: var(--bg);
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 11px;
}
.delivery-card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding-bottom: 8px;
  border-bottom: 1px solid var(--line);
}
.delivery-card-title { font-size: 13px; font-weight: 640; color: var(--text); }
.delivery-card-sub { font-size: 11px; color: var(--text-3); }
.delivery-field { display: flex; flex-direction: column; gap: 5px; }
.delivery-field-row-2 { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
.delivery-field-row-3 { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; }
.delivery-field-label { font-size: 12px; font-weight: 580; color: var(--text); }
.delivery-field-hint { font-size: 11px; color: var(--text-3); }
.delivery-input-wrap { display: flex; align-items: center; gap: 6px; }
.delivery-num-input {
  width: 100%;
  min-width: 0;
  height: 30px;
  padding: 0 9px;
  border-radius: 7px;
  border: 1px solid var(--line-strong);
  background: var(--bg);
  color: var(--text);
  font-size: 12.5px;
}
.delivery-num-input.invalid { border-color: var(--err); background: var(--err-soft); }
.delivery-unit { font-size: 11.5px; color: var(--text-3); white-space: nowrap; flex-shrink: 0; }
.delivery-switch-row {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 7px 9px;
  border-radius: 8px;
  border: 1px solid var(--line);
  background: var(--sidebar);
  cursor: pointer;
  font-size: 12px;
}
.delivery-switch-text { display: flex; flex-direction: column; gap: 2px; }
.delivery-quota-list { display: flex; flex-direction: column; gap: 7px; }
.delivery-quota-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 92px auto;
  gap: 6px;
  align-items: center;
}
.delivery-sim-list { display: flex; flex-direction: column; gap: 6px; }
.delivery-sim-item {
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid var(--line);
  background: var(--bg);
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 12px;
}
.delivery-sim-item.ready { border-color: var(--ok-border); background: var(--ok-soft); }
.delivery-diff-list { display: flex; flex-direction: column; gap: 5px; }
.delivery-diff-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 11.5px;
  padding: 4px 8px;
  border-radius: 6px;
  background: var(--warn-soft);
  color: var(--warn);
}

.remote-nodes-bar-actions { display: flex; align-items: center; gap: 6px; flex-shrink: 0; }
.remote-nodes-editor { display: flex; flex-direction: column; gap: 12px; }
.remote-node-card {
  border: 1px solid var(--line-strong);
  border-radius: 10px;
  background: var(--bg);
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.remote-node-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding-bottom: 8px;
  border-bottom: 1px solid var(--line);
  flex-wrap: wrap;
}
.remote-node-title-row { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; min-width: 0; }
.remote-node-actions { display: flex; align-items: center; gap: 6px; flex-shrink: 0; }
.remote-concurrency-row { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; margin-top: 2px; }
.remote-concurrency-input { width: 92px; flex: 0 0 92px; }
.remote-ip-chips { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; margin-top: 2px; }
.remote-ip-chip {
  height: 24px;
  padding: 0 9px;
  border-radius: 999px;
  border: 1px solid var(--line-strong);
  background: var(--sidebar);
  color: var(--text-2);
  font-size: 11.5px;
  font-family: var(--mono);
  cursor: pointer;
}
.remote-ip-chip:hover { border-color: var(--accent); color: var(--text); }
.remote-ip-chip.active {
  border-color: var(--ok-border);
  background: var(--ok-soft);
  color: var(--ok);
  font-weight: 600;
}
.remote-node-adv-toggle {
  align-self: flex-start;
  background: transparent;
  border: none;
  padding: 2px 0;
  color: var(--text-2);
  font-size: 11.5px;
  cursor: pointer;
}
.remote-node-adv-toggle:hover { color: var(--text); }
.remote-node-adv-box {
  display: flex;
  flex-direction: column;
  gap: 9px;
  padding-top: 8px;
  border-top: 1px dashed var(--line);
}
.remote-probe-card {
  border: 1px solid var(--line-strong);
  border-radius: 9px;
  background: var(--bg);
  padding: 10px 11px;
  display: flex;
  flex-direction: column;
  gap: 7px;
  font-size: 12px;
}
.remote-probe-card.ok { border-color: var(--ok-border); }
.remote-probe-card.err { border-color: var(--err-border); }
.remote-probe-row {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
  font-size: 11.5px;
  padding: 4px 7px;
  border-radius: 6px;
  background: var(--sidebar);
}
.remote-probe-row.ok { background: var(--ok-soft); color: var(--ok); }
.remote-probe-row.err { background: var(--err-soft); color: var(--err); }
.remote-probe-detail { text-align: right; word-break: break-all; }

.intake-modal-body { flex: 1; min-height: 0; display: grid; grid-template-columns: 1.15fr 1fr; overflow: hidden; }
.intake-editor-pane,
.intake-preview-pane {
  display: flex;
  flex-direction: column;
  min-height: 0;
  overflow-y: auto;
  padding: 14px 16px 18px;
  gap: 12px;
}
.intake-preview-pane { border-left: 1px solid var(--line); background: var(--sidebar); }
.intake-pane-bar { display: flex; align-items: flex-start; justify-content: space-between; gap: 8px; flex-shrink: 0; }
.intake-pane-heading { display: flex; flex-direction: column; gap: 2px; font-size: 12.5px; min-width: 0; }
.intake-pane-title-row { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; }
.intake-pane-hint { font-size: 11.5px; color: var(--text-3); }

.intake-stale-bar {
  padding: 7px 10px;
  border-radius: 8px;
  border: 1px solid var(--info-border);
  background: var(--info-soft);
  color: var(--info);
  font-size: 11.5px;
  font-weight: 560;
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}
.intake-stale-dot {
  width: 7px;
  height: 7px;
  border-radius: 999px;
  background: var(--info-dot);
  flex-shrink: 0;
}
.intake-preview-body.stale { opacity: 0.56; transition: opacity 0.14s ease; }

.intake-repo-list,
.intake-preview-body,
.intake-repo-body,
.intake-sample-list,
.intake-reason-list,
.intake-warn-list,
.intake-map-list { display: flex; flex-direction: column; gap: 10px; }

.intake-repo-card {
  border: 1px solid var(--line-strong);
  border-radius: 10px;
  background: var(--bg);
  display: flex;
  flex-direction: column;
}
.intake-repo-card.paused { border-style: dashed; background: var(--sidebar); }
.intake-repo-head {
  padding: 9px 11px;
  border-bottom: 1px solid var(--line);
  background: var(--surface-2);
  border-radius: 9px 9px 0 0;
  display: flex;
  align-items: center;
  gap: 8px;
}
.intake-repo-body { padding: 11px 12px 12px; gap: 12px; }
.intake-repo-badge {
  font-size: 11px;
  font-weight: 560;
  padding: 2px 7px;
  border-radius: 999px;
  background: var(--ok-soft);
  color: var(--ok);
  border: 1px solid var(--ok-border);
  white-space: nowrap;
}
.intake-repo-badge.paused {
  background: var(--surface-2);
  color: var(--text-3);
  border: 1px dashed var(--line-strong);
}
.intake-repo-name-input,
.intake-text-input {
  flex: 1;
  min-width: 0;
  height: 30px;
  padding: 0 9px;
  border-radius: 7px;
  border: 1px solid var(--line-strong);
  background: var(--bg);
  font-size: 12.5px;
}
.intake-repo-name-input { font-weight: 580; }
.intake-del-btn {
  padding: 4px 8px;
  border-radius: 6px;
  font-size: 11.5px;
  font-weight: 540;
  color: var(--err);
  background: var(--err-soft);
  border: 1px solid var(--err-border);
  white-space: nowrap;
}

/* Pipeline Fields — Help Text Directly Beneath Title (Fixes Narrow Column Wrap) */
.intake-field { display: flex; flex-direction: column; gap: 7px; }
.intake-repo-body > .intake-field + .intake-field {
  padding-top: 10px;
  border-top: 1px dashed var(--line);
}
.intake-field-head {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.intake-field-title-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.intake-field-title-left { display: flex; align-items: center; gap: 7px; min-width: 0; }
.intake-step-num {
  width: 18px;
  height: 18px;
  border-radius: 5px;
  background: var(--surface-2);
  border: 1px solid var(--line-strong);
  color: var(--text-2);
  font-size: 11px;
  font-weight: 680;
  display: grid;
  place-items: center;
  flex-shrink: 0;
}
.intake-field-label { font-size: 12.5px; font-weight: 600; color: var(--text); }
.intake-field-meta {
  font-size: 10.5px;
  color: var(--text-3);
  background: var(--surface-2);
  padding: 1px 6px;
  border-radius: 4px;
  white-space: nowrap;
}
.intake-field-help { font-size: 11.5px; color: var(--text-3); padding-left: 25px; }
.intake-field-controls { padding-left: 25px; display: flex; flex-direction: column; gap: 7px; }

.intake-segmented {
  display: inline-flex;
  align-self: flex-start;
  padding: 2px;
  border-radius: 7px;
  background: var(--surface-2);
  border: 1px solid var(--line);
  gap: 2px;
}
.intake-seg-btn { padding: 4px 10px; border-radius: 5px; font-size: 12px; color: var(--text-2); font-weight: 500; }
.intake-seg-btn.active { background: var(--bg); color: var(--text); font-weight: 600; box-shadow: var(--shadow-sm); }

.intake-toggle-row,
.intake-chips-box { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }

.intake-toggle-pill {
  padding: 4px 9px;
  border-radius: 7px;
  border: 1px solid var(--line-strong);
  background: var(--surface);
  font-size: 12px;
  font-weight: 540;
  color: var(--text-2);
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.intake-toggle-pill.active {
  background: var(--surface-2);
  border-color: var(--accent);
  color: var(--text);
  box-shadow: inset 0 0 0 1px var(--accent);
}
.intake-toggle-pill.state-open.active {
  background: var(--ok-soft);
  border-color: var(--ok-border);
  color: var(--ok);
  box-shadow: none;
}
.intake-toggle-pill.state-closed.active {
  background: var(--warn-soft);
  border-color: var(--warn-border);
  color: var(--warn);
  box-shadow: none;
}

/* Downstream Trust Level Micro-Badges */
.intake-trust-tag {
  font-size: 10.5px;
  font-weight: 600;
  padding: 1px 5px;
  border-radius: 4px;
}
.intake-trust-tag.auto { background: var(--ok-soft); color: var(--ok); }
.intake-trust-tag.supervised { background: var(--warn-soft); color: var(--warn); }
.intake-trust-tag.manual { background: var(--surface-2); color: var(--text-2); border: 1px solid var(--line); }

/* Property-Operator Filter Clauses & Tag Polarity Tokens */
.intake-clause-list { display: flex; flex-direction: column; gap: 6px; }
.intake-clause-row {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 6px 8px;
  border-radius: 8px;
  border: 1px solid var(--line);
  background: var(--sidebar);
}
.intake-clause-row.exclude { background: var(--exclude-bg); border-color: var(--exclude-border); }
.intake-op-badge {
  flex-shrink: 0;
  height: 22px;
  padding: 0 7px;
  border-radius: 5px;
  font-size: 11px;
  font-weight: 600;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 82px;
  border: 1px solid var(--line-strong);
  background: var(--surface);
  color: var(--text-2);
}
.intake-op-badge.all { color: var(--info); border-color: var(--info-border); background: var(--info-soft); }
.intake-op-badge.any { color: var(--ok); border-color: var(--ok-border); background: var(--ok-soft); }
.intake-op-badge.none { color: var(--exclude-fg); border-color: var(--exclude-border); background: var(--surface); }

.intake-chip {
  height: 22px;
  padding: 0 7px;
  border-radius: 5px;
  border: 1px solid var(--include-border);
  background: var(--include-bg);
  color: var(--include-fg);
  font-size: 11.5px;
  font-weight: 540;
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
.intake-chip.include .intake-chip-mark { color: var(--include-mark); font-weight: 700; }
.intake-chip.exclude {
  background: var(--surface);
  border-color: var(--exclude-border);
  color: var(--exclude-fg);
}
.intake-chip.exclude .intake-chip-mark { color: var(--exclude-mark); font-weight: 700; }
.intake-chip.conflict {
  background: var(--err-soft);
  border-color: var(--err);
  color: var(--err);
}
.intake-chip-x { font-size: 12px; color: var(--text-3); padding: 0 1px; line-height: 1; }
.intake-chip-x:hover { color: var(--err); }
.intake-chip-empty,
.intake-map-arrow { font-size: 11.5px; color: var(--text-3); }

/* Searchable Combobox */
.intake-combo-bar { display: flex; align-items: center; gap: 6px; position: relative; }
.intake-op-select {
  height: 30px;
  padding: 0 8px;
  border-radius: 7px;
  border: 1px solid var(--line-strong);
  background: var(--surface-2);
  color: var(--text);
  font-size: 12px;
  font-weight: 560;
  flex-shrink: 0;
}
.intake-combo-wrap { flex: 1; min-width: 0; position: relative; }
.intake-combo-input {
  width: 100%;
  height: 30px;
  padding: 0 72px 0 9px;
  border-radius: 7px;
  border: 1px solid var(--line-strong);
  background: var(--bg);
  font-size: 12px;
}
.intake-combo-case {
  position: absolute;
  right: 7px;
  top: 50%;
  transform: translateY(-50%);
  font-size: 10px;
  color: var(--text-3);
  background: var(--surface-2);
  padding: 1px 5px;
  border-radius: 4px;
  pointer-events: none;
}
.intake-combo-menu {
  position: absolute;
  top: calc(100% + 4px);
  left: 0;
  right: 0;
  z-index: 40;
  border-radius: 9px;
  border: 1px solid var(--line-strong);
  background: var(--surface);
  box-shadow: var(--shadow-md);
  overflow: hidden;
}
.intake-combo-menu-head {
  padding: 5px 9px;
  font-size: 10.5px;
  color: var(--text-3);
  background: var(--sidebar);
  border-bottom: 1px solid var(--line);
  display: flex;
  justify-content: space-between;
  gap: 8px;
}
.intake-combo-list {
  max-height: 188px;
  overflow-y: auto;
  padding: 4px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.intake-combo-opt {
  width: 100%;
  padding: 5px 8px;
  border-radius: 6px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 12px;
  text-align: left;
}
.intake-combo-opt:hover:not(:disabled),
.intake-combo-opt.focused { background: var(--hover); }
.intake-combo-opt.focused { outline: 1px solid var(--line-strong); }
.intake-combo-opt:disabled { opacity: 0.55; }
.intake-combo-opt-left { display: flex; align-items: center; gap: 6px; min-width: 0; }
.intake-combo-facet {
  font-size: 10.5px;
  color: var(--text-3);
  background: var(--surface-2);
  padding: 1px 6px;
  border-radius: 999px;
  flex-shrink: 0;
}
.intake-combo-hint {
  padding: 6px 9px;
  font-size: 11px;
  background: var(--warn-soft);
  color: var(--warn);
  border-top: 1px solid var(--warn-border);
}

/* Static Validation Box */
.intake-validation-list { display: flex; flex-direction: column; gap: 6px; }
.intake-validation-item {
  padding: 7px 9px;
  border-radius: 8px;
  border: 1px solid var(--warn-border);
  background: var(--warn-soft);
  color: var(--warn);
  font-size: 11.5px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.intake-validation-item.err {
  border-color: var(--err-border);
  background: var(--err-soft);
  color: var(--err);
}

/* Progressive Disclosure: Advanced Mapping */
.intake-advanced {
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--sidebar);
  overflow: hidden;
}
.intake-advanced.highlight-pulse { box-shadow: 0 0 0 2px var(--info-dot); }
.intake-advanced-trigger {
  width: 100%;
  padding: 7px 10px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 12px;
  font-weight: 560;
  color: var(--text-2);
}
.intake-advanced-trigger:hover { background: var(--hover); color: var(--text); }
.intake-advanced-action { font-size: 11px; color: var(--info); flex-shrink: 0; }
.intake-advanced-body {
  padding: 10px;
  border-top: 1px solid var(--line);
  background: var(--bg);
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.intake-advanced-body .intake-field-help { padding-left: 0; }
.intake-chip-input-row,
.intake-map-row { display: flex; align-items: center; gap: 6px; }

/* Speculative Diff Plan Card */
.intake-diff-card {
  padding: 9px 11px;
  border-radius: 9px;
  border: 1px solid var(--line-strong);
  background: var(--bg);
  display: flex;
  flex-direction: column;
  gap: 7px;
}
.intake-diff-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 11.5px;
  font-weight: 600;
  color: var(--text-2);
}
.intake-diff-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 6px; }
.intake-diff-cell {
  padding: 6px 8px;
  border-radius: 7px;
  border: 1px solid var(--line);
  background: var(--sidebar);
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.intake-diff-cell.add { background: var(--warn-soft); border-color: var(--warn-border); }
.intake-diff-cell.drop { background: var(--info-soft); border-color: var(--info-border); }
.intake-diff-num { font-size: 14.5px; font-weight: 700; line-height: 1.2; }
.intake-diff-cell.add .intake-diff-num { color: var(--warn); }
.intake-diff-cell.drop .intake-diff-num { color: var(--info); }
.intake-diff-lbl { font-size: 11px; font-weight: 540; color: var(--text-2); }
.intake-diff-sub { font-size: 10.5px; color: var(--text-3); line-height: 1.3; }

/* Fixed 2x2 KPI Cards — Strictly Vertical Stack */
.intake-kpi-grid { display: grid; grid-template-columns: repeat(2, 1fr); gap: 8px; }
.intake-kpi-card {
  padding: 10px 11px;
  border-radius: 9px;
  border: 1px solid var(--line);
  background: var(--bg);
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.intake-kpi-card.danger { background: var(--err-soft); border-color: var(--err-border); }
.intake-kpi-card.warn,
.intake-kpi-card.highlight { background: var(--warn-soft); border-color: var(--warn-border); }
.intake-kpi-card.safe { background: var(--ok-soft); border-color: var(--ok-border); }
.intake-kpi-label {
  font-size: 11.5px;
  font-weight: 560;
  color: var(--text-2);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}
.intake-kpi-value { font-size: 20px; font-weight: 700; line-height: 1.2; letter-spacing: -0.02em; }
.intake-kpi-sub { font-size: 11px; color: var(--text-3); line-height: 1.35; }
.intake-kpi-card.danger .intake-kpi-label,
.intake-kpi-card.danger .intake-kpi-value { color: var(--err); }
.intake-kpi-card.warn .intake-kpi-label,
.intake-kpi-card.warn .intake-kpi-value,
.intake-kpi-card.highlight .intake-kpi-label,
.intake-kpi-card.highlight .intake-kpi-value { color: var(--warn); }
.intake-kpi-card.safe .intake-kpi-label,
.intake-kpi-card.safe .intake-kpi-value { color: var(--ok); }

/* Preview Sections */
.intake-preview-section { display: flex; flex-direction: column; gap: 7px; }
.intake-preview-section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 12px;
  font-weight: 620;
  color: var(--text);
}

/* Sample Cards — Fixed Spaced Flex-Wrap Metadata */
.intake-sample-item,
.intake-warn-item {
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid var(--line);
  background: var(--bg);
  font-size: 12px;
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.intake-sample-top { display: flex; align-items: center; gap: 7px; min-width: 0; }
.intake-sample-title { font-weight: 540; flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.intake-sample-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 7px;
  font-size: 11px;
  color: var(--text-3);
}
.intake-meta-pill {
  display: inline-flex;
  align-items: center;
  padding: 1px 5px;
  border-radius: 4px;
  background: var(--surface-2);
  color: var(--text-2);
  font-size: 10.5px;
}
.intake-warn-item { background: var(--warn-soft); color: var(--warn); border-color: var(--warn-border); }
.intake-warn-item.err { background: var(--err-soft); color: var(--err); border-color: var(--err-border); }

/* Filtered Reasons — Justified Key-Value Rows + Tabular Numbers + Proportional Bar */
.intake-micro-tabs {
  display: inline-flex;
  padding: 2px;
  border-radius: 6px;
  background: var(--surface-2);
  border: 1px solid var(--line);
  gap: 2px;
}
.intake-micro-tab { padding: 2px 7px; border-radius: 4px; font-size: 10.5px; color: var(--text-2); font-weight: 540; }
.intake-micro-tab.active { background: var(--bg); color: var(--text); font-weight: 600; box-shadow: var(--shadow-sm); }
.intake-pipeline-note {
  font-size: 11px;
  color: var(--text-3);
  padding: 5px 8px;
  border-radius: 6px;
  background: var(--surface-2);
}
.intake-reason-card {
  border-radius: 8px;
  border: 1px solid var(--line);
  background: var(--bg);
  overflow: hidden;
}
.intake-reason-row {
  width: 100%;
  padding: 7px 10px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 12px;
  text-align: left;
}
.intake-reason-row:hover { background: var(--hover); }
.intake-reason-left { display: flex; align-items: center; gap: 6px; min-width: 0; flex: 1; }
.intake-reason-step {
  width: 17px;
  height: 17px;
  border-radius: 4px;
  background: var(--surface-2);
  color: var(--text-3);
  font-size: 10px;
  font-weight: 680;
  display: grid;
  place-items: center;
  flex-shrink: 0;
}
.intake-reason-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.intake-reason-right { display: flex; align-items: center; gap: 7px; flex-shrink: 0; }
.intake-reason-bar {
  width: 58px;
  height: 6px;
  border-radius: 999px;
  background: var(--surface-2);
  overflow: hidden;
}
.intake-reason-bar-fill { display: block; height: 100%; border-radius: 999px; background: var(--text-2); opacity: 0.55; }
.intake-reason-bar-fill.warn { background: var(--warn-dot); opacity: 1; }
.intake-reason-count { font-size: 12px; font-weight: 640; min-width: 40px; text-align: right; }
.intake-reason-jump {
  padding: 2px 6px;
  border-radius: 4px;
  background: var(--info-soft);
  color: var(--info);
  font-size: 10.5px;
  font-weight: 600;
}
.intake-reason-drill {
  padding: 7px 10px;
  border-top: 1px dashed var(--line);
  background: var(--sidebar);
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.intake-reason-drill-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 11.5px;
  color: var(--text-2);
}

/* Single-Issue Policy Troubleshooter */
.intake-ts-card {
  border-radius: 9px;
  border: 1px solid var(--line-strong);
  background: var(--bg);
  padding: 9px 10px;
  display: flex;
  flex-direction: column;
  gap: 7px;
}
.intake-ts-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 5px 8px;
  border-radius: 6px;
  background: var(--surface-2);
  font-size: 11.5px;
}
.intake-ts-steps { display: flex; flex-direction: column; gap: 4px; }
.intake-ts-step {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 4px 7px;
  border-radius: 5px;
  font-size: 11.5px;
}
.intake-ts-step.pass { color: var(--text-2); }
.intake-ts-step.fail { background: var(--err-soft); color: var(--err); font-weight: 560; }
.intake-ts-step.skip { color: var(--text-3); }
.intake-ts-step-left { display: flex; align-items: center; gap: 6px; flex-shrink: 0; }
.intake-ts-step-detail { text-align: right; min-width: 0; overflow: hidden; text-overflow: ellipsis; }

/* Footer & Action States */
.intake-modal-foot {
  padding: 10px 18px;
  border-top: 1px solid var(--line);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-shrink: 0;
}
.intake-foot-status { font-size: 12px; color: var(--text-2); }
.intake-foot-status.dirty { color: var(--warn); font-weight: 560; }
.intake-foot-status.err { color: var(--err); font-weight: 560; }
.intake-foot-actions { display: flex; gap: 8px; flex-shrink: 0; }
.intake-save-btn {
  height: 30px;
  padding: 0 12px;
  border-radius: 7px;
  background: var(--accent);
  color: var(--accent-fg);
  font-size: 12.5px;
  font-weight: 560;
}
.intake-save-btn.warn { background: var(--warn-dot); color: #ffffff; }
html[data-theme="dark"] .intake-save-btn.warn { color: #111214; }
.intake-save-btn.danger { background: var(--err); color: #ffffff; }
.intake-save-btn:disabled { opacity: 0.42; cursor: not-allowed; }

/* Guardrail Sub-modals (High-Risk Confirm & Unsaved Changes Guard) */
.intake-submodal-backdrop {
  position: absolute;
  inset: 0;
  background: rgba(15, 23, 42, 0.46);
  backdrop-filter: blur(2px);
  display: grid;
  place-items: center;
  padding: 18px;
  z-index: 80;
}
.intake-submodal {
  width: min(460px, 100%);
  border-radius: 12px;
  border: 1px solid var(--line-strong);
  background: var(--surface);
  box-shadow: var(--shadow-lg);
  overflow: hidden;
  display: flex;
  flex-direction: column;
}
.intake-submodal-head {
  padding: 14px 16px 12px;
  border-bottom: 1px solid var(--line);
  display: flex;
  align-items: flex-start;
  gap: 10px;
}
.intake-submodal-icon {
  width: 28px;
  height: 28px;
  border-radius: 8px;
  display: grid;
  place-items: center;
  font-size: 14px;
  font-weight: 700;
  flex-shrink: 0;
}
.intake-submodal-icon.warn { background: var(--warn-soft); color: var(--warn); }
.intake-submodal-icon.err { background: var(--err-soft); color: var(--err); }
.intake-submodal-title { margin: 0; font-size: 14px; font-weight: 640; }
.intake-submodal-desc { margin: 3px 0 0; font-size: 12px; color: var(--text-2); }
.intake-submodal-body { padding: 12px 16px; display: flex; flex-direction: column; gap: 9px; font-size: 12px; }
.intake-risk-box {
  padding: 9px 11px;
  border-radius: 8px;
  background: var(--err-soft);
  border: 1px solid var(--err-border);
  color: var(--err);
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.intake-ratchet-note {
  padding: 8px 10px;
  border-radius: 7px;
  background: var(--surface-2);
  border: 1px solid var(--line);
  color: var(--text-2);
  font-size: 11.5px;
}
.intake-submodal-foot {
  padding: 10px 16px;
  border-top: 1px solid var(--line);
  background: var(--sidebar);
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}

.node-badge {
  display: inline-flex;
  align-items: center;
  font-family: var(--mono);
  font-size: 10.5px;
  font-weight: 550;
  line-height: 16px;
  height: 18px;
  padding: 0 6px;
  border-radius: 5px;
  border: 1px solid transparent;
  flex-shrink: 0;
  white-space: nowrap;
  max-width: 112px;
  overflow: hidden;
  text-overflow: ellipsis;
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
.node-badge-compact {
  font-size: 10px;
  height: 17px;
  line-height: 15px;
  padding: 0 5px;
  max-width: 92px;
}

/* ==================== Watchdog Stall, Live Todo Dock & Effort Picker ==================== */
.stall-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 18px;
  padding: 0 6px;
  border-radius: 999px;
  border: 1px solid var(--stall-warn-border);
  background: var(--stall-warn-bg);
  color: var(--stall-warn-fg);
  font-size: 10.5px;
  font-weight: 560;
  white-space: nowrap;
  flex-shrink: 0;
}
.stall-badge.stall-hard {
  border-color: var(--stall-hard-border);
  background: var(--stall-hard-bg);
  color: var(--stall-hard-fg);
}
.stall-badge.stall-interrupted {
  border-color: var(--stall-interrupted-border);
  background: var(--stall-interrupted-bg);
  color: var(--stall-interrupted-fg);
}
.guidance-banner.stall-warn {
  border-color: var(--stall-warn-border);
  background: var(--stall-warn-bg);
}
.guidance-banner.stall-hard {
  border-color: var(--stall-hard-border);
  background: var(--stall-hard-bg);
}
.guidance-banner.stall-interrupted {
  border-color: var(--stall-interrupted-border);
  background: var(--stall-interrupted-bg);
}

.todo-dock {
  margin: 0 16px 8px;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--surface-2);
  overflow: hidden;
  flex-shrink: 0;
}
.todo-dock.is-stalled {
  border-color: var(--stall-warn-border);
}
.todo-dock.is-hard-stalled {
  border-color: var(--stall-hard-border);
}
.todo-dock-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  width: 100%;
  padding: 7px 10px;
  border: 0;
  background: transparent;
  color: var(--text);
  font-size: 12px;
  text-align: left;
  cursor: pointer;
}
.todo-dock-head:hover { background: var(--hover); }
.todo-dock-title {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  font-weight: 560;
}
.todo-dock-active-step {
  color: var(--text-2);
  font-weight: 420;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 420px;
}
.todo-dock-meta {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  color: var(--text-2);
  font-size: 11px;
  flex-shrink: 0;
}
.todo-dock-bar {
  height: 2px;
  background: var(--line);
  overflow: hidden;
}
.todo-dock-bar-fill {
  height: 100%;
  background: var(--info-dot);
  transition: width 0.18s ease;
}
.todo-dock.is-complete .todo-dock-bar-fill { background: var(--ok-dot); }
.todo-dock.is-stalled .todo-dock-bar-fill { background: var(--stall-warn-fg); }
.todo-dock.is-hard-stalled .todo-dock-bar-fill { background: var(--stall-hard-fg); }
.todo-dock-list {
  margin: 0;
  padding: 6px 10px 8px;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 4px;
  max-height: 180px;
  overflow-y: auto;
  border-top: 1px solid var(--line);
}
.todo-step {
  display: flex;
  align-items: baseline;
  gap: 6px;
  font-size: 12px;
  line-height: 1.4;
  color: var(--text-2);
}
.todo-step-icon {
  width: 14px;
  text-align: center;
  flex-shrink: 0;
  font-family: var(--mono);
  font-size: 11px;
}
.todo-step.status-completed { color: var(--text-3); text-decoration: line-through; }
.todo-step.status-completed .todo-step-icon { color: var(--ok); text-decoration: none; }
.todo-step.status-in_progress { color: var(--text); font-weight: 540; }
.todo-step.status-in_progress .todo-step-icon { color: var(--info-dot); }
.todo-step.status-failed { color: var(--err); }
.todo-step.status-skipped { color: var(--text-3); }
.todo-step.todo-step-stalled {
  color: var(--stall-warn-fg);
  font-weight: 580;
}
.todo-step.todo-step-stalled.hard { color: var(--stall-hard-fg); }
.todo-dock-explanation {
  padding: 4px 10px 6px;
  font-size: 11.5px;
  color: var(--text-2);
  border-top: 1px dashed var(--line);
}

.direct-chat-strip {
  margin: 0 16px 8px;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--surface);
  overflow: hidden;
  flex-shrink: 0;
}
.direct-chat-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  width: 100%;
  padding: 6px 10px;
  border: 0;
  background: transparent;
  color: var(--text-2);
  font-size: 11.5px;
  text-align: left;
  cursor: pointer;
}
.direct-chat-head:hover { background: var(--hover); color: var(--text); }
.direct-chat-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 6px 10px 8px;
  max-height: 170px;
  overflow-y: auto;
  border-top: 1px solid var(--line);
}
.direct-chat-item {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 5px 8px;
  border-radius: 7px;
  background: var(--surface-2);
  font-size: 12px;
  line-height: 1.45;
}
.direct-chat-item.role-user {
  background: var(--user-bubble);
}
.direct-chat-item-meta {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 10.5px;
  color: var(--text-3);
}
.direct-chat-item-text {
  color: var(--text);
  white-space: pre-wrap;
  word-break: break-word;
}

.effort-picker-slot {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
.effort-select {
  height: 24px;
  padding: 0 6px;
  border-radius: 6px;
  border: 1px solid var(--line-strong);
  background: var(--surface);
  color: var(--text);
  font-family: var(--mono);
  font-size: 11px;
  cursor: pointer;
}
.effort-select:hover:not(:disabled) { border-color: var(--info-border); }
.effort-select:disabled { opacity: 0.65; cursor: not-allowed; }

.toast {
  position: fixed;
  bottom: 18px;
  left: 50%;
  transform: translateX(-50%);
  padding: 7px 14px;
  border-radius: 999px;
  background: var(--accent);
  color: var(--accent-fg);
  font-size: 12.5px;
  font-weight: 520;
  box-shadow: var(--shadow-md);
  z-index: 90;
  opacity: 0;
  pointer-events: none;
  transition: opacity 0.16s ease;
}
.toast.show { opacity: 1; }

@media (max-width: 820px) {
  .workbench-topbar.topbar { padding: 0 8px; gap: 6px; }
  .topbar-cmd-btn,
  .workbench-topbar .health-chip #runtime-status,
  .workbench-topbar .health-chip .chip-sep,
  .workbench-topbar .rules-trigger-label { display: none; }
  .readonly-pill { max-width: 86px; }
  .focus-zero-pulse { grid-template-columns: 1fr; }
  .intake-modal-body { grid-template-columns: 1fr; }
  .intake-preview-pane { border-left: 0; border-top: 1px solid var(--line); }
  .delivery-field-row-2,
  .delivery-field-row-3,
  .decision-contrast-grid,
  .decision-ibis-grid { grid-template-columns: 1fr; }
  .decision-clue-row { grid-template-columns: 1fr; gap: 4px; }
  .focus-grid { flex-direction: column; }
  .focus-queue-col,
  .focus-queue-col.narrow-fallback { width: 100%; }
  .drawer-footer { display: none; }
}

/* ==================== Control Plane v4: Trace Waterfall, Unified Identity & Multi-Dim Modals ==================== */
.cp-coord-mode-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.cp-coord-dot {
  width: 6px;
  height: 6px;
  border-radius: 999px;
  background: var(--ok-dot);
  flex-shrink: 0;
}
.cp-top-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 28px;
  padding: 0 10px;
  border-radius: 8px;
  border: 1px solid var(--ok-border);
  background: var(--ok-soft);
  color: var(--ok);
  font-size: 12px;
  font-weight: 560;
  cursor: pointer;
  white-space: nowrap;
}
.cp-top-pill.accumulating {
  border-color: var(--info-border);
  background: var(--info-soft);
  color: var(--info);
}
.cp-top-pill-dot {
  width: 6px;
  height: 6px;
  border-radius: 999px;
  background: currentColor;
}

/* Task Header: Overall Progress & Bottleneck Jump */
.cp-master-plan-wrap {
  position: relative;
  flex-shrink: 0;
}
.cp-master-plan-btn {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  height: 26px;
  padding: 0 9px;
  border-radius: 7px;
  border: 1px solid var(--line-strong);
  background: var(--surface-2);
  color: var(--text);
  font-size: 12px;
  font-weight: 540;
  cursor: pointer;
  white-space: nowrap;
}
.cp-master-plan-btn:hover { background: var(--hover); }
.cp-mp-bar {
  width: 48px;
  height: 5px;
  border-radius: 999px;
  background: var(--line);
  overflow: hidden;
  display: inline-flex;
}
.cp-mp-fill {
  display: block;
  height: 100%;
  border-radius: 999px;
  background: var(--ok-dot);
  width: 0%;
  transition: width 0.25s ease;
}
.cp-master-plan-popover {
  position: absolute;
  top: calc(100% + 6px);
  left: 0;
  width: 430px;
  max-width: min(92vw, 460px);
  max-height: 68vh;
  overflow-y: auto;
  border-radius: 14px;
  border: 1px solid var(--line-strong);
  background: var(--surface);
  box-shadow: var(--shadow-lg);
  z-index: 65;
  padding: 12px 14px;
}
.cp-bottleneck-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 26px;
  padding: 0 10px;
  border-radius: 999px;
  border: 1px solid var(--err-border);
  background: var(--err-soft);
  color: var(--err);
  font-size: 12px;
  font-weight: 560;
  cursor: pointer;
  white-space: nowrap;
  flex-shrink: 0;
}
.cp-bottleneck-btn:hover { filter: brightness(0.96); }

/* Unified Locked Identity Badges (W1..W9 + COORD) */
.cp-w-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 20px;
  min-width: 28px;
  padding: 0 6px;
  border-radius: 5px;
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.02em;
  flex-shrink: 0;
  line-height: 1;
}
.cp-w-badge.cp-w-sm { height: 17px; min-width: 24px; padding: 0 4px; font-size: 10px; }
.cp-w-badge.cp-w-c0 { background: rgba(79, 70, 229, 0.12); color: #4338ca; }
.cp-w-badge.cp-w-c1 { background: rgba(8, 145, 178, 0.12); color: #0e7490; }
.cp-w-badge.cp-w-c2 { background: rgba(100, 116, 139, 0.14); color: #475569; }
.cp-w-badge.cp-w-c3 { background: rgba(147, 51, 234, 0.12); color: #7e22ce; }
.cp-w-badge.cp-w-c4 { background: rgba(5, 150, 105, 0.13); color: #047857; }
.cp-w-badge.cp-w-c5 { background: rgba(225, 29, 72, 0.12); color: #be123c; }
.cp-w-badge.cp-w-c6 { background: rgba(2, 132, 199, 0.12); color: #0369a1; }
.cp-w-badge.cp-w-c7 { background: rgba(217, 119, 6, 0.13); color: #b45309; }
.cp-w-badge.cp-w-coord { background: var(--info-soft); color: var(--info); }

@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) .cp-w-badge.cp-w-c0 { background: rgba(99, 102, 241, 0.22); color: #a5b4fc; }
  :root:not([data-theme="light"]) .cp-w-badge.cp-w-c1 { background: rgba(6, 182, 212, 0.22); color: #67e8f9; }
  :root:not([data-theme="light"]) .cp-w-badge.cp-w-c2 { background: rgba(148, 163, 184, 0.2); color: #cbd5e1; }
  :root:not([data-theme="light"]) .cp-w-badge.cp-w-c3 { background: rgba(168, 85, 247, 0.22); color: #d8b4fe; }
  :root:not([data-theme="light"]) .cp-w-badge.cp-w-c4 { background: rgba(16, 185, 129, 0.22); color: #6ee7b7; }
  :root:not([data-theme="light"]) .cp-w-badge.cp-w-c5 { background: rgba(244, 63, 94, 0.22); color: #fda4af; }
  :root:not([data-theme="light"]) .cp-w-badge.cp-w-c6 { background: rgba(56, 189, 248, 0.22); color: #7dd3fc; }
  :root:not([data-theme="light"]) .cp-w-badge.cp-w-c7 { background: rgba(245, 158, 11, 0.22); color: #fcd34d; }
}
html[data-theme="dark"] .cp-w-badge.cp-w-c0 { background: rgba(99, 102, 241, 0.22); color: #a5b4fc; }
html[data-theme="dark"] .cp-w-badge.cp-w-c1 { background: rgba(6, 182, 212, 0.22); color: #67e8f9; }
html[data-theme="dark"] .cp-w-badge.cp-w-c2 { background: rgba(148, 163, 184, 0.2); color: #cbd5e1; }
html[data-theme="dark"] .cp-w-badge.cp-w-c3 { background: rgba(168, 85, 247, 0.22); color: #d8b4fe; }
html[data-theme="dark"] .cp-w-badge.cp-w-c4 { background: rgba(16, 185, 129, 0.22); color: #6ee7b7; }
html[data-theme="dark"] .cp-w-badge.cp-w-c5 { background: rgba(244, 63, 94, 0.22); color: #fda4af; }
html[data-theme="dark"] .cp-w-badge.cp-w-c6 { background: rgba(56, 189, 248, 0.22); color: #7dd3fc; }
html[data-theme="dark"] .cp-w-badge.cp-w-c7 { background: rgba(245, 158, 11, 0.22); color: #fcd34d; }

.cp-ro-tag {
  display: inline-flex;
  align-items: center;
  padding: 1px 5px;
  border-radius: 4px;
  border: 1px solid var(--line-strong);
  background: var(--surface-2);
  color: var(--text-3);
  font-size: 10px;
  font-weight: 560;
  flex-shrink: 0;
  white-space: nowrap;
}

.cp-status-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 7px;
  border-radius: 6px;
  font-size: 11px;
  font-weight: 560;
  flex-shrink: 0;
  white-space: nowrap;
}
.cp-status-pill.is-running { background: var(--ok-soft); color: var(--ok); }
.cp-status-pill.is-stalled { background: var(--err-soft); color: var(--err); }
.cp-status-pill.is-paused { background: var(--warn-soft); color: var(--warn); }
.cp-status-pill.is-waiting { background: var(--surface-2); color: var(--text-2); }
.cp-status-pill.is-delivered { background: var(--ok-soft); color: var(--ok); }
.cp-status-pill.is-failed,
.cp-status-pill.is-reassigned { background: var(--err-soft); color: var(--err); }
.cp-status-dot {
  width: 6px;
  height: 6px;
  border-radius: 999px;
  background: currentColor;
  flex-shrink: 0;
}

/* Strict 3-Column Execution Trace Waterfall (Zero Overlap Guaranteed) */
.overview-stack {
  width: 100%;
  display: flex;
  flex-direction: column;
}
.cp-waterfall-shell {
  order: -1;
  border: 1px solid var(--line);
  border-radius: 14px;
  background: var(--surface);
  overflow: hidden;
  margin-bottom: 14px;
}
.cp-wf-grid {
  display: grid;
  grid-template-columns: minmax(230px, 310px) minmax(220px, 1fr) 92px;
}
.cp-wf-head {
  border-bottom: 1px solid var(--line);
  background: var(--surface-2);
  min-height: 40px;
  align-items: center;
}
.cp-wf-head-left {
  padding: 6px 12px;
  border-right: 1px solid var(--line);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}
.cp-wf-head-axis {
  position: relative;
  height: 36px;
  padding: 0 20px;
  display: flex;
  align-items: center;
}
.cp-wf-axis-inner {
  position: relative;
  width: 100%;
  height: 100%;
  display: flex;
  align-items: center;
}
.cp-wf-tick {
  position: absolute;
  font-size: 11px;
  color: var(--text-3);
  white-space: nowrap;
  transform: translateX(-50%);
}
.cp-wf-tick.is-zero { transform: none; }
.cp-wf-now-badge {
  position: absolute;
  padding: 1px 6px;
  border-radius: 4px;
  background: var(--err-dot);
  color: #ffffff;
  font-size: 10px;
  font-weight: 700;
  white-space: nowrap;
  transform: translateX(-50%);
  z-index: 3;
}
.cp-wf-head-act {
  padding: 0 8px;
  border-left: 1px solid var(--line);
  text-align: center;
  font-size: 11px;
  color: var(--text-3);
}
.cp-wf-body {
  position: relative;
}
.cp-wf-row {
  position: relative;
  border-bottom: 1px solid var(--line);
  transition: background-color 0.12s ease, opacity 0.16s ease;
  cursor: pointer;
}
.cp-wf-row:last-child { border-bottom: 0; }
.cp-wf-row:hover { background: var(--hover); }
.cp-wf-row.is-brushed { background: var(--warn-soft); }
.cp-wf-row.is-selected { background: var(--info-soft); }
.cp-wf-row.is-selected::before {
  content: "";
  position: absolute;
  left: 0;
  top: 0;
  bottom: 0;
  width: 3px;
  background: var(--info-dot);
}
.cp-wf-row.is-crit-dim { opacity: 0.42; }
.cp-wf-row.is-crit-dim:hover,
.cp-wf-row.is-crit-dim.is-selected,
.cp-wf-row.is-crit-dim.is-brushed { opacity: 0.98; }

.cp-wf-cell-label {
  padding: 9px 12px;
  border-right: 1px solid var(--line);
  display: flex;
  flex-direction: column;
  justify-content: center;
  gap: 4px;
  min-width: 0;
}
.cp-wf-cell-label.is-child {
  padding: 7px 12px 7px 34px;
  position: relative;
}
.cp-wf-cell-label.is-child::before {
  content: "";
  position: absolute;
  left: 22px;
  top: 0;
  bottom: 0;
  border-left: 1px solid var(--line-strong);
}
.cp-wf-title-line {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.cp-wf-title {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  flex: 1;
}
.cp-wf-sub-line {
  padding-left: 34px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 11px;
  color: var(--text-3);
  min-width: 0;
}
.cp-wf-sub-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cp-wf-drill-link {
  border: 0;
  background: transparent;
  color: var(--info);
  font-size: 11px;
  cursor: pointer;
  padding: 0;
  flex-shrink: 0;
  white-space: nowrap;
}
.cp-wf-drill-link:hover { text-decoration: underline; }

.cp-wf-cell-track {
  padding: 0 20px;
  display: flex;
  align-items: center;
  min-height: 44px;
}
.cp-wf-track-inner {
  position: relative;
  width: 100%;
  height: 36px;
}
.cp-wf-bar {
  position: absolute;
  top: 50%;
  transform: translateY(-50%);
  height: 24px;
  border-radius: 7px;
  overflow: hidden;
  display: flex;
  align-items: center;
  min-width: 16px;
}
.cp-wf-bar.is-compact { height: 15px; border-radius: 4px; }
.cp-wf-bar.is-root { height: 9px; border-radius: 999px; background: var(--surface-2); }
.cp-wf-bar.is-running { background: linear-gradient(90deg, #059669, #10b981); color: #ffffff; }
.cp-wf-bar.is-tools { background: linear-gradient(90deg, #0284c7, #0ea5e9); color: #ffffff; }
.cp-wf-bar.is-turn { background: linear-gradient(90deg, #4f46e5, #7c3aed); color: #ffffff; }
.cp-wf-bar.is-paused { background: var(--warn-soft); border: 1px dashed var(--warn-border); color: var(--warn); }
.cp-wf-bar.is-delivered { background: var(--ok-dot); opacity: 0.8; color: #ffffff; }
.cp-wf-bar.is-failed,
.cp-wf-bar.is-reassigned { background: var(--err-soft); border: 1px dashed var(--err-border); color: var(--err); }
.cp-wf-bar.is-crit { box-shadow: 0 0 0 1.5px var(--warn-dot), 0 0 10px rgba(217, 119, 6, 0.25); }

.cp-seg-slice {
  height: 100%;
  border-right: 1.5px solid var(--surface);
  display: flex;
  align-items: center;
  overflow: hidden;
  cursor: pointer;
}
.cp-seg-slice:last-child { border-right: 0; }
.cp-seg-slice:hover { filter: brightness(1.1); }
.cp-seg-done { background: rgba(16, 185, 129, 0.62); }
.cp-seg-done.on-stalled { background: rgba(37, 99, 235, 0.72); }
.cp-seg-running { background: linear-gradient(90deg, #059669, #10b981); }
.cp-seg-active-head { background: #3b82f6; height: 100%; flex-shrink: 0; }

.cp-stall-stripe {
  height: 100%;
  flex: 1;
  display: flex;
  align-items: center;
  padding-left: 5px;
  background-image: repeating-linear-gradient(
    -45deg,
    rgba(225, 29, 72, 0.86) 0px,
    rgba(225, 29, 72, 0.86) 6px,
    rgba(217, 119, 6, 0.74) 6px,
    rgba(217, 119, 6, 0.74) 12px
  );
  background-size: 24px 24px;
  animation: cpStallFlow 2s linear infinite;
}
@keyframes cpStallFlow {
  from { background-position: 0 0; }
  to { background-position: 24px 0; }
}
.cp-bar-chip {
  padding: 1px 5px;
  border-radius: 4px;
  background: rgba(15, 23, 42, 0.78);
  color: #ffffff;
  font-size: 10.5px;
  font-weight: 700;
  white-space: nowrap;
}
.cp-bar-dur {
  position: absolute;
  top: 50%;
  transform: translateY(-50%);
  font-size: 11px;
  color: var(--text-3);
  white-space: nowrap;
  pointer-events: none;
}
.cp-bar-dur.is-err { color: var(--err); font-weight: 600; }

.cp-wf-cell-act {
  padding: 0 8px;
  border-left: 1px solid var(--line);
  display: flex;
  align-items: center;
  justify-content: center;
}
.cp-act-btn {
  height: 26px;
  padding: 0 9px;
  border-radius: 7px;
  border: 1px solid var(--line-strong);
  background: var(--surface);
  color: var(--text);
  font-size: 11.5px;
  font-weight: 560;
  cursor: pointer;
  white-space: nowrap;
  opacity: 0.15;
  transition: opacity 0.12s ease, background-color 0.12s ease;
}
.cp-wf-row:hover .cp-act-btn,
.cp-wf-row.is-selected .cp-act-btn,
.cp-act-btn.always-visible { opacity: 1; }
.cp-act-btn.is-danger {
  background: var(--err-dot);
  border-color: var(--err-dot);
  color: #ffffff;
}
.cp-act-btn.is-primary {
  background: var(--ok-dot);
  border-color: var(--ok-dot);
  color: #ffffff;
}

.cp-seg-control {
  display: inline-flex;
  padding: 2px;
  border-radius: 8px;
  background: var(--surface);
  border: 1px solid var(--line);
  gap: 2px;
}
.cp-seg-btn {
  border: 0;
  background: transparent;
  color: var(--text-2);
  font-size: 11.5px;
  font-weight: 520;
  padding: 3px 8px;
  border-radius: 6px;
  cursor: pointer;
  white-space: nowrap;
}
.cp-seg-btn.active {
  background: var(--surface-2);
  color: var(--text);
  font-weight: 600;
}
.cp-crit-btn {
  border: 1px solid transparent;
  background: transparent;
  color: var(--text-3);
  font-size: 11.5px;
  font-weight: 540;
  padding: 3px 8px;
  border-radius: 6px;
  cursor: pointer;
  white-space: nowrap;
}
.cp-crit-btn.active {
  background: var(--warn-soft);
  border-color: var(--warn-border);
  color: var(--warn);
}

/* Floating Row Action Menu */
.cp-row-action-menu {
  position: fixed;
  z-index: 80;
  width: 214px;
  border-radius: 12px;
  border: 1px solid var(--line-strong);
  background: var(--surface);
  box-shadow: var(--shadow-lg);
  padding: 6px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.cp-row-action-head {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 4px 8px 6px;
  font-size: 11px;
  color: var(--text-3);
  border-bottom: 1px solid var(--line);
  margin-bottom: 2px;
}
.cp-row-menu-item {
  border: 0;
  background: transparent;
  color: var(--text);
  font-size: 12px;
  padding: 7px 9px;
  border-radius: 7px;
  text-align: left;
  cursor: pointer;
  display: flex;
  align-items: center;
  gap: 8px;
}
.cp-row-menu-item:hover { background: var(--hover); }
.cp-row-menu-item.is-danger { color: var(--err); font-weight: 600; }
.cp-row-menu-item.is-warn { color: var(--warn); }

/* Right Inspector: Steps Panel & Collapsible Startup Background Snapshot */
.cp-rinsp-steps-panel {
  display: flex;
  flex-direction: column;
  min-height: 0;
}
.cp-rinsp-steps-head {
  padding: 10px 14px;
  border-bottom: 1px solid var(--line);
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.cp-rinsp-steps-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 12px 14px;
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 10px;
}
.cp-rinsp-steps-body > * {
  width: 100%;
  max-width: none;
  margin-left: 0;
  margin-right: 0;
}
.cp-step-card {
  padding: 9px 11px;
  border-radius: 10px;
  border: 1px solid var(--line);
  background: var(--surface-2);
  display: flex;
  flex-direction: column;
  gap: 5px;
  cursor: pointer;
}
.cp-step-card.is-focus {
  border-color: var(--info-border);
  background: var(--info-soft);
}
.cp-step-card-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 12px;
}
.cp-step-bar-bg {
  width: 100%;
  height: 5px;
  border-radius: 999px;
  background: var(--line);
  position: relative;
  overflow: hidden;
}
.cp-step-bar-fill {
  position: absolute;
  top: 0;
  bottom: 0;
  border-radius: 999px;
  background: var(--ok-dot);
}
.cp-step-bar-fill.is-running { background: var(--info-dot); }
.cp-step-bar-fill.is-failed { background: var(--err-dot); }

.cp-startup-snapshot {
  margin: 10px 12px 4px;
  border: 1px solid var(--line-strong);
  border-radius: 11px;
  background: var(--surface-2);
  overflow: hidden;
  flex-shrink: 0;
}
.cp-startup-snapshot.has-handoff { border-color: var(--warn-border); }
.cp-snap-toggle {
  width: 100%;
  border: 0;
  background: transparent;
  color: var(--text);
  padding: 9px 11px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 12px;
  cursor: pointer;
  text-align: left;
}
.cp-snap-toggle:hover { background: var(--hover); }
.cp-snap-body {
  padding: 10px 12px 12px;
  border-top: 1px solid var(--line);
  background: var(--surface);
  display: flex;
  flex-direction: column;
  gap: 10px;
  font-size: 12px;
  max-height: 36vh;
  overflow-y: auto;
}
.cp-snap-section-title {
  font-size: 11px;
  font-weight: 620;
  color: var(--text-2);
  display: flex;
  justify-content: space-between;
  margin-bottom: 4px;
}
.cp-handoff-box {
  padding: 9px 10px;
  border-radius: 9px;
  border: 1px solid var(--warn-border);
  background: var(--warn-soft);
  color: var(--text);
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 11.5px;
}

/* Composer Enhancements: Mid-Turn Steer Status Strip & Lightweight /btw Toggle */
.cp-composer-status {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 5px 10px;
  border-radius: 8px;
  font-size: 11.5px;
  font-weight: 540;
  line-height: 1.35;
  border: 1px solid var(--line);
  background: var(--surface);
  color: var(--text-2);
}
.cp-composer-status.is-steer {
  background: var(--info-soft);
  border-color: var(--info-border);
  color: var(--info);
}
.cp-composer-status.is-approval {
  background: var(--warn-soft);
  border-color: var(--warn-border);
  color: var(--warn);
}
.cp-composer-status.is-btw {
  background: var(--accent-soft, var(--info-soft));
  border-color: var(--accent-border, var(--info-border));
  color: var(--accent, var(--info));
}
.cp-composer-status.is-legacy {
  background: var(--surface);
  border-color: var(--line-strong);
  color: var(--text-2);
}
.composer-box.is-approval {
  border-color: var(--warn-border);
}
.composer-box.is-btw {
  border-color: var(--accent-border, var(--info-border));
}
.cp-composer-target-chip {
  display: inline-flex;
  align-items: center;
  padding: 2px 7px;
  border-radius: 6px;
  font-size: 11px;
  font-weight: 700;
  background: var(--info-soft);
  color: var(--info);
  flex-shrink: 0;
}
.cp-btw-toggle {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 26px;
  padding: 0 9px;
  border-radius: 7px;
  border: 1px solid var(--line-strong);
  background: var(--surface);
  color: var(--text-2);
  font-size: 11.5px;
  font-weight: 540;
  white-space: nowrap;
  cursor: pointer;
  flex-shrink: 0;
  transition: background-color 120ms ease, border-color 120ms ease, color 120ms ease;
}
.cp-btw-toggle:hover {
  background: var(--hover);
  color: var(--text);
}
.cp-btw-toggle.is-active {
  background: var(--accent-soft, var(--info-soft));
  border-color: var(--accent-border, var(--info-border));
  color: var(--accent, var(--info));
  font-weight: 600;
}

/* Decision Card: Custom Plan + GitHub Assignee Editable Combobox */
.cp-custom-decision-bar {
  margin-top: 10px;
  padding-top: 10px;
  border-top: 1px solid var(--line);
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.cp-custom-decision-row {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
}
.cp-custom-plan-input {
  flex: 1 1 220px;
  height: 34px;
  padding: 0 10px;
  border-radius: 8px;
  border: 1px solid var(--line-strong);
  background: var(--surface-2);
  color: var(--text);
  font-size: 12.5px;
}
.cp-gh-combo {
  position: relative;
  flex: 0 1 230px;
  min-width: 190px;
}
.cp-gh-combo-box {
  height: 34px;
  padding: 0 8px;
  border-radius: 8px;
  border: 1px solid var(--line-strong);
  background: var(--surface-2);
  display: flex;
  align-items: center;
  gap: 5px;
}
.cp-gh-combo-input {
  flex: 1;
  min-width: 0;
  border: 0;
  background: transparent;
  color: var(--text);
  font-size: 12px;
  outline: none;
}
.cp-gh-combo-toggle {
  border: 0;
  background: transparent;
  color: var(--text-3);
  cursor: pointer;
  padding: 2px 4px;
}
.cp-gh-combo-toggle:disabled { opacity: 0.45; cursor: not-allowed; }
.cp-gh-menu {
  position: absolute;
  bottom: calc(100% + 6px);
  top: auto;
  right: 0;
  width: 280px;
  max-width: 88vw;
  border-radius: 11px;
  border: 1px solid var(--line-strong);
  background: var(--surface);
  box-shadow: var(--shadow-lg);
  z-index: 80;
  overflow: hidden;
}
.cp-gh-menu[hidden] { display: none; }
.cp-gh-menu.is-open-down {
  top: calc(100% + 6px);
  bottom: auto;
}
.cp-gh-menu-head {
  padding: 6px 10px;
  border-bottom: 1px solid var(--line);
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 11px;
  color: var(--text-3);
}
.cp-gh-menu-list {
  max-height: 200px;
  overflow-y: auto;
  padding: 4px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.cp-gh-menu-list > .cp-kpi-sub { padding: 6px 8px; }
.cp-gh-menu-item {
  border: 0;
  background: transparent;
  color: var(--text);
  padding: 6px 8px;
  border-radius: 7px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 12px;
  cursor: pointer;
  text-align: left;
}
.cp-gh-menu-item:hover { background: var(--hover); }
.cp-custom-submit-btn {
  height: 34px;
  padding: 0 12px;
  border-radius: 8px;
  border: 1px solid var(--ok-border);
  background: var(--ok-dot);
  color: #ffffff;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
}
.cp-transfer-only-btn {
  height: 34px;
  padding: 0 11px;
  border-radius: 8px;
  border: 1px solid var(--warn-border);
  background: var(--warn-soft);
  color: var(--warn);
  font-size: 12px;
  font-weight: 560;
  cursor: pointer;
  white-space: nowrap;
}

/* Intake Rules Collapsible Advanced Governance */
.cp-intake-advanced {
  margin-top: 12px;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--surface-2);
  overflow: hidden;
}
.cp-intake-adv-toggle {
  width: 100%;
  border: 0;
  background: transparent;
  color: var(--text);
  padding: 9px 12px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 12px;
  font-weight: 560;
  cursor: pointer;
}
.cp-intake-adv-body {
  padding: 10px 12px 12px;
  border-top: 1px solid var(--line);
  background: var(--surface);
  display: flex;
  flex-direction: column;
  gap: 8px;
  font-size: 12px;
  color: var(--text-2);
}

/* Multi-Dimensional Stats Modal & Reassign Modal */
.cp-stats-modal {
  width: min(820px, 94vw);
  max-height: 86vh;
  border-radius: 16px;
  border: 1px solid var(--line-strong);
  background: var(--surface);
  box-shadow: var(--shadow-lg);
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
.cp-reassign-modal {
  width: min(520px, 94vw);
  max-height: 84vh;
  border-radius: 16px;
  border: 1px solid var(--line-strong);
  background: var(--surface);
  box-shadow: var(--shadow-lg);
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
.cp-modal-head {
  padding: 14px 18px;
  border-bottom: 1px solid var(--line);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.cp-modal-title-group {
  display: flex;
  align-items: center;
  gap: 8px;
}
.cp-modal-title {
  margin: 0;
  font-size: 15px;
  font-weight: 680;
}
.cp-modal-head-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}
.cp-modal-tabs {
  padding: 0 18px;
  border-bottom: 1px solid var(--line);
  background: var(--surface-2);
  display: flex;
  gap: 18px;
  overflow-x: auto;
}
.cp-modal-tab {
  border: 0;
  border-bottom: 2px solid transparent;
  background: transparent;
  color: var(--text-2);
  font-size: 12.5px;
  font-weight: 540;
  padding: 10px 2px;
  cursor: pointer;
  white-space: nowrap;
}
.cp-modal-tab.active {
  color: var(--text);
  border-bottom-color: var(--info-dot);
  font-weight: 620;
}
.cp-modal-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 16px 18px;
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 14px;
}
.cp-modal-body > * {
  width: 100%;
  max-width: none;
  margin-left: 0;
  margin-right: 0;
}
.cp-modal-foot {
  padding: 11px 18px;
  border-top: 1px solid var(--line);
  background: var(--surface-2);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  font-size: 11.5px;
  color: var(--text-3);
}
.cp-kpi-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 10px;
}
.cp-kpi-card {
  padding: 12px;
  border-radius: 11px;
  background: var(--surface-2);
  border: 1px solid var(--line);
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.cp-kpi-label { font-size: 11.5px; color: var(--text-3); }
.cp-kpi-value { font-size: 19px; font-weight: 700; color: var(--text); }
.cp-kpi-value.is-ok { color: var(--ok); }
.cp-kpi-value.is-info { color: var(--info); }
.cp-kpi-sub { font-size: 11px; color: var(--text-3); }
.cp-stats-panel {
  padding: 13px 14px;
  border-radius: 12px;
  background: var(--surface-2);
  border: 1px solid var(--line);
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.cp-stats-panel-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 12.5px;
  font-weight: 600;
}
.cp-trend-bars {
  height: 104px;
  display: flex;
  align-items: flex-end;
  gap: 10px;
  padding-top: 8px;
}
.cp-trend-col {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 5px;
  min-width: 0;
}
.cp-trend-stack {
  width: 100%;
  max-width: 44px;
  height: 78px;
  display: flex;
  flex-direction: column;
  justify-content: flex-end;
  gap: 2px;
}
.cp-trend-seg { width: 100%; border-radius: 3px; min-height: 4px; }
.cp-trend-seg.is-ok { background: var(--ok-dot); }
.cp-trend-seg.is-warn { background: var(--warn-dot); }
.cp-trend-seg.is-err { background: var(--err-dot); }
.cp-progress-track {
  width: 100%;
  height: 7px;
  border-radius: 999px;
  background: var(--line);
  overflow: hidden;
  display: flex;
}
.cp-progress-seg { height: 100%; }
.cp-progress-seg.is-ok { background: var(--ok-dot); }
.cp-progress-seg.is-info { background: var(--info-dot); }
.cp-progress-seg.is-warn { background: var(--warn-dot); }
.cp-progress-seg.is-err { background: var(--err-dot); }
.cp-stats-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 7px 0;
  border-bottom: 1px solid var(--line);
  font-size: 12px;
}
.cp-stats-row:last-child { border-bottom: 0; }
.cp-node-choice {
  padding: 10px 12px;
  border-radius: 10px;
  border: 1px solid var(--line);
  background: var(--surface-2);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  cursor: pointer;
}
.cp-node-choice.is-picked {
  border-color: var(--info-border);
  background: var(--info-soft);
}
.workbench-topbar .health-chip {
  min-width: 0;
  flex-shrink: 1;
  overflow: hidden;
  text-overflow: ellipsis;
}
.workbench-topbar .rules-trigger-btn,
.workbench-topbar .theme-btn,
.workbench-topbar .new-task-btn,
.workbench-topbar .cp-top-pill {
  flex-shrink: 0;
}
@media (max-width: 1600px) {
  .workbench-topbar .health-chip #runtime-status,
  .workbench-topbar .health-chip .chip-sep,
  .workbench-topbar .readonly-pill.writable { display: none; }
}
@media (max-width: 1180px) {
  .workbench-topbar .topbar-cmd-btn,
  .workbench-topbar .health-chip #connection-text { display: none; }
  .workbench-topbar .mode-btn { padding: 0 9px; font-size: 11.5px; }
}
@media (max-width: 720px) {
  .cp-wf-grid { grid-template-columns: 185px minmax(140px, 1fr) 76px; }
  .cp-kpi-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}

/* ==================== Track D: Bug -> AutoTest Three-Stage Workbench ==================== */
.bta-modal { width: min(1240px, 96vw); max-height: 92vh; display: flex; flex-direction: column; overflow: hidden; }
.bta-head {
  padding: 12px 18px;
  border-bottom: 1px solid var(--line);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  background: var(--surface);
}
.bta-head-left { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; min-width: 0; }
.bta-logo-mark {
  width: 26px; height: 26px; border-radius: 7px;
  background: var(--accent); color: var(--accent-fg);
  display: inline-flex; align-items: center; justify-content: center;
  font-weight: 700; font-size: 13px; flex-shrink: 0;
}
.bta-head-title { font-size: 15px; font-weight: 700; color: var(--text); margin: 0; }
.bta-tag {
  padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 600;
  border: 1px solid var(--line); background: var(--surface-2); color: var(--text-2);
}
.bta-coverage-bar {
  display: inline-flex; align-items: center; gap: 7px;
  margin-left: 6px; padding-left: 12px; border-left: 1px solid var(--line);
  font-size: 11.5px; color: var(--text-2);
}
.bta-progress-track {
  width: 82px; height: 6px; border-radius: 999px;
  background: var(--surface-2); border: 1px solid var(--line); overflow: hidden; display: inline-block;
}
.bta-progress-fill { display: block; height: 100%; background: var(--ok-dot); border-radius: 999px; }
.bta-head-right { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; flex-shrink: 0; }
.bta-seg-group {
  display: inline-flex; align-items: center;
  padding: 2px; border-radius: 9px;
  background: var(--surface-2); border: 1px solid var(--line);
}
.bta-seg-btn {
  border: 0; background: transparent; color: var(--text-2);
  padding: 4px 10px; border-radius: 7px; font-size: 12px; cursor: pointer;
}
.bta-seg-btn:hover:not(:disabled) { color: var(--text); }
.bta-seg-btn.active {
  background: var(--surface); color: var(--text); font-weight: 600;
  box-shadow: var(--shadow-sm);
}
.bta-issues-inline { width: 170px; padding: 4px 8px; font-size: 12px; }
.bta-scan-btn { display: inline-flex; align-items: center; gap: 6px; }
.bta-scan-time { color: var(--text-3); font-size: 11px; }

.bta-stage-strip {
  padding: 11px 18px;
  background: var(--sidebar);
  border-bottom: 1px solid var(--line);
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 10px;
}
.bta-stage-card {
  text-align: left;
  padding: 10px 13px;
  border-radius: 12px;
  border: 1.5px solid var(--line);
  background: var(--surface-2);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  cursor: pointer;
  opacity: 0.82;
  transition: border-color 0.14s, background 0.14s, opacity 0.14s, box-shadow 0.14s;
}
.bta-stage-card:hover { opacity: 1; background: var(--surface); }
.bta-stage-card.active { background: var(--surface); opacity: 1; box-shadow: var(--shadow-sm); }
.bta-stage-card.active.stage-pending { border-color: var(--warn-dot); }
.bta-stage-card.active.stage-inprogress { border-color: var(--info-dot); }
.bta-stage-card.active.stage-processed { border-color: var(--ok-dot); }
.bta-stage-info { min-width: 0; }
.bta-stage-title-row { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.bta-stage-name { font-size: 13.5px; font-weight: 700; color: var(--text); }
.bta-dot { width: 6px; height: 6px; border-radius: 50%; display: inline-block; flex-shrink: 0; }
.bta-dot.warn { background: var(--warn-dot); }
.bta-dot.info { background: var(--info-dot); }
.bta-dot.ok { background: var(--ok-dot); }
.bta-dot.muted { background: var(--text-3); }
.bta-stage-chip { padding: 1px 7px; border-radius: 999px; font-size: 11px; font-weight: 600; }
.bta-stage-chip.warn { background: var(--warn-soft); color: var(--warn); }
.bta-stage-chip.info { background: var(--info-soft); color: var(--info); }
.bta-stage-chip.ok { background: var(--ok-soft); color: var(--ok); }
.bta-stage-sub { font-size: 11.5px; color: var(--text-2); margin-top: 3px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.bta-stage-num-box { text-align: right; flex-shrink: 0; }
.bta-stage-num { font-size: 22px; font-weight: 800; line-height: 1; color: var(--text); }
.bta-stage-unit { font-size: 11px; color: var(--text-3); margin-top: 3px; }

.bta-stale-strip {
  padding: 7px 18px;
  background: var(--info-soft);
  border-bottom: 1px solid var(--info-border);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  font-size: 12px;
  color: var(--text);
}
.bta-stale-left { display: flex; align-items: center; gap: 8px; min-width: 0; }
.bta-stale-badge {
  padding: 2px 7px; border-radius: 6px; font-size: 11px; font-weight: 600;
  background: var(--surface); border: 1px solid var(--info-border); color: var(--info); flex-shrink: 0;
}
.bta-stale-actions { display: flex; align-items: center; gap: 10px; flex-shrink: 0; }
.bta-link-btn { border: 0; background: transparent; color: var(--info); font-size: 12px; font-weight: 600; cursor: pointer; }
.bta-link-btn:hover { text-decoration: underline; }

.bta-body-grid {
  display: grid;
  grid-template-columns: 224px minmax(0, 1fr);
  flex: 1 1 auto;
  min-height: 360px;
  overflow: hidden;
}
.bta-left-tree {
  background: var(--sidebar);
  border-right: 1px solid var(--line);
  padding: 11px 9px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.bta-tree-group { display: flex; flex-direction: column; gap: 3px; }
.bta-tree-divider { border-top: 1px solid var(--line); padding-top: 11px; }
.bta-tree-title { padding: 0 8px 4px; font-size: 11px; font-weight: 700; color: var(--text-3); }
.bta-tree-list { display: flex; flex-direction: column; gap: 2px; }
.bta-tree-item {
  width: 100%;
  border: 1px solid transparent;
  background: transparent;
  border-radius: 8px;
  padding: 6px 8px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 12px;
  color: var(--text-2);
  cursor: pointer;
  text-align: left;
}
.bta-tree-item:hover { background: var(--hover); color: var(--text); }
.bta-tree-item.active {
  background: var(--surface);
  color: var(--text);
  font-weight: 600;
  border-color: var(--line);
  box-shadow: var(--shadow-sm);
}
.bta-tree-item-left { display: flex; align-items: center; gap: 7px; min-width: 0; }
.bta-tree-item-label { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.bta-tree-count {
  padding: 1px 6px; border-radius: 999px; font-size: 11px;
  background: var(--surface-2); color: var(--text-2); flex-shrink: 0;
}
.bta-tree-count.alert { background: var(--warn-dot); color: #fff; font-weight: 700; }

.bta-right-pane { display: flex; flex-direction: column; min-width: 0; min-height: 0; background: var(--surface); }
.bta-toolbar {
  padding: 9px 14px;
  border-bottom: 1px solid var(--line);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}
.bta-search-wrap { display: flex; align-items: center; gap: 10px; flex: 1; min-width: 210px; }
.bta-search-input {
  width: 290px; max-width: 100%; padding: 6px 10px; border-radius: 8px;
  border: 1px solid var(--line-strong); background: var(--surface-2);
  color: var(--text); font-size: 12px;
}
.bta-quick-btns { display: flex; align-items: center; gap: 6px; flex-shrink: 0; }
.bta-select-all-btn { border-color: var(--info-border); color: var(--info); font-weight: 600; }

.bta-tbl-head {
  padding: 7px 14px;
  background: var(--sidebar);
  border-bottom: 1px solid var(--line);
  display: grid;
  align-items: center;
  gap: 10px;
  font-size: 11.5px;
  font-weight: 600;
  color: var(--text-3);
}
.bta-tbl-body { flex: 1 1 auto; overflow-y: auto; min-height: 220px; max-height: 460px; }
.bta-tbl-row {
  padding: 8px 14px;
  border-bottom: 1px solid var(--line);
  display: grid;
  align-items: center;
  gap: 10px;
  font-size: 12.5px;
}
.bta-tbl-row.clickable { cursor: pointer; }
.bta-tbl-row:hover { background: var(--hover); }
.bta-tbl-row.is-selected { background: var(--info-soft); }
.cols-pending { grid-template-columns: 22px 62px minmax(0, 1fr) 108px 124px 82px; }
.cols-inprog { grid-template-columns: 62px minmax(0, 1fr) 118px 110px 92px; }
.cols-processed { grid-template-columns: 62px minmax(0, 1fr) 142px 136px 82px; }

.bta-cb { width: 15px; height: 15px; accent-color: var(--accent); cursor: pointer; margin: 0; }
.bta-issue-link { color: var(--info); text-decoration: none; font-weight: 700; font-size: 12px; }
.bta-issue-link.is-done { color: var(--text-2); }
.bta-issue-link:hover { text-decoration: underline; }
.bta-title-cell { min-width: 0; }
.bta-row-title { font-weight: 500; color: var(--text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.bta-row-sub { font-size: 11.5px; color: var(--text-3); margin-top: 2px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.bta-row-sub.warn { color: var(--warn); }
.bta-pill {
  display: inline-flex; align-items: center; gap: 4px;
  padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 600;
  border: 1px solid var(--line); background: var(--surface-2); color: var(--text-2); white-space: nowrap;
}
.bta-pill.warn { border-color: var(--warn-border); background: var(--warn-soft); color: var(--warn); }
.bta-pill.info { border-color: var(--info-border); background: var(--info-soft); color: var(--info); }
.bta-pill.ok { border-color: var(--ok-border); background: var(--ok-soft); color: var(--ok); }
.bta-col-mod { font-size: 12px; color: var(--text-2); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.bta-col-cases { font-size: 11.5px; color: var(--text); font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.bta-col-date { font-size: 11.5px; color: var(--text-3); text-align: right; }
.bta-col-right { text-align: right; }
.bta-mini-btn { padding: 3px 10px; font-size: 11.5px; }
.bta-muted { color: var(--text-3); font-size: 11.5px; }
.bta-load-more-row { padding: 10px; text-align: center; }

/* Contextual Bottom Bar */
.bta-bottom-bar {
  padding: 10px 18px;
  border-top: 1px solid var(--line-strong);
  background: #14161a;
  color: #f8fafc;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.bta-bottom-bar.idle {
  background: var(--sidebar);
  color: var(--text-2);
  font-size: 12px;
  flex-direction: row;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.bta-bar-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
.bta-sel-left { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; min-width: 0; }
.bta-sel-badge { padding: 3px 9px; border-radius: 999px; background: #2563eb; color: #fff; font-size: 12px; font-weight: 700; }
.bta-sel-chips { display: flex; align-items: center; gap: 5px; flex-wrap: wrap; }
.bta-sel-chip {
  display: inline-flex; align-items: center; gap: 4px;
  padding: 2px 7px; border-radius: 999px;
  background: rgba(255, 255, 255, 0.12); color: #f8fafc;
  font-size: 11px; border: 1px solid rgba(255, 255, 255, 0.16);
}
.bta-sel-rm { border: 0; background: transparent; color: #cbd5e1; cursor: pointer; padding: 0 2px; font-size: 13px; line-height: 1; }
.bta-sel-rm:hover { color: #fff; }
.bta-sel-more { font-size: 11.5px; color: #94a3b8; }
.bta-sel-plan-hint { font-size: 11.5px; color: #93c5fd; font-weight: 500; }
.bta-sel-right { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; flex-shrink: 0; }
.bta-dark-select {
  padding: 5px 8px; border-radius: 8px; font-size: 12px;
  background: #232730; color: #f8fafc; border: 1px solid rgba(255, 255, 255, 0.22);
}
.bta-dark-ghost-btn {
  padding: 5px 10px; border-radius: 8px; font-size: 12px;
  background: rgba(255, 255, 255, 0.08); color: #e2e8f0;
  border: 1px solid rgba(255, 255, 255, 0.22); cursor: pointer;
}
.bta-cta-light-btn {
  padding: 6px 14px; border-radius: 8px; border: 0;
  background: #ffffff; color: #14161a; font-size: 12px; font-weight: 700; cursor: pointer;
}
.bta-cta-light-btn:hover:not(:disabled) { background: #e2e8f0; }
.bta-cta-light-btn:disabled { opacity: 0.5; cursor: not-allowed; }
.bta-adv-drawer {
  padding-top: 9px;
  border-top: 1px solid rgba(255, 255, 255, 0.14);
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 12px;
  font-size: 12px;
  color: #e2e8f0;
}
.bta-adv-col { display: flex; flex-direction: column; gap: 6px; }
.bta-adv-inline-row { display: flex; align-items: center; gap: 8px; }
.bta-dark-check { display: inline-flex; align-items: center; gap: 6px; cursor: pointer; color: #e2e8f0; }
.bta-adv-input {
  width: 100%; padding: 6px 10px; border-radius: 8px; font-size: 12px;
  background: #232730; color: #fff; border: 1px solid rgba(255, 255, 255, 0.22);
}
.bta-adv-tip { font-size: 11px; color: #94a3b8; }
.rules-trigger-count.warn { background: var(--warn-dot); color: #fff; }
@media (max-width: 960px) {
  .bta-stage-strip { grid-template-columns: 1fr; }
  .bta-body-grid { grid-template-columns: 1fr; }
  .bta-left-tree { border-right: 0; border-bottom: 1px solid var(--line); max-height: 200px; }
  .bta-adv-drawer { grid-template-columns: 1fr; }
  .bta-coverage-bar { display: none; }
}
`;
