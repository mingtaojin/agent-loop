export const dashboardCss = String.raw`
:root {
  color-scheme: light;
  --bg: #f5f7f9;
  --surface: #ffffff;
  --surface-subtle: #f9fafb;
  --surface-hover: #f3f6f8;
  --surface-selected: #edf7f4;
  --line: #e4e8ee;
  --line-strong: #d0d7e2;
  --text: #0f172a;
  --text-secondary: #475569;
  --text-muted: #64748b;
  --text-faint: #94a3b8;

  --brand: #1c3b33;
  --brand-accent: #0f766e;
  --brand-soft: #e6f4f0;

  --p0-text: #b45309;
  --p0-dot: #f59e0b;
  --p0-bg: #fffbeb;
  --p0-border: #fde68a;
  --p0-bar: #f59e0b;

  --p1-text: #b91c1c;
  --p1-dot: #ef4444;
  --p1-bg: #fef2f2;
  --p1-border: #fecaca;
  --p1-bar: #ef4444;

  --p2-text: #0f766e;
  --p2-dot: #10b981;
  --p2-bg: #ecfdf5;
  --p2-border: #a7f3d0;

  --p3-text: #475569;
  --p3-dot: #94a3b8;
  --p3-bg: #f1f5f9;
  --p3-border: #e2e8f0;

  --p4-text: #64748b;
  --p4-dot: #cbd5e1;
  --p4-bg: #f8fafc;
  --p4-border: #e2e8f0;

  --mono: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace;
  --sans: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
  --radius-sm: 6px;
  --radius-md: 8px;
  --radius-lg: 10px;
  --shadow-sm: 0 1px 2px rgba(15, 23, 42, 0.04);
  --shadow-drawer: -8px 0 32px rgba(15, 23, 42, 0.08), -1px 0 0 rgba(15, 23, 42, 0.06);
  --shadow-float: 0 6px 20px rgba(15, 23, 42, 0.14);
  --drawer-width: 580px;
}

* { box-sizing: border-box; }
html, body { height: 100%; margin: 0; padding: 0; overflow: hidden; }
body {
  font-family: var(--sans);
  font-size: 13px;
  line-height: 1.5;
  color: var(--text);
  background: var(--bg);
  -webkit-font-smoothing: antialiased;
}

button, input, select { font: inherit; color: inherit; }
button { cursor: pointer; border: 0; background: none; padding: 0; }
button:focus-visible, a:focus-visible, input:focus-visible, select:focus-visible, summary:focus-visible {
  outline: 2px solid var(--brand-accent);
  outline-offset: 2px;
}
a { color: inherit; text-decoration: none; }
[hidden] { display: none !important; }
.tnum { font-variant-numeric: tabular-nums; }
.mono { font-family: var(--mono); }

.app {
  display: flex;
  flex-direction: column;
  height: 100vh;
  width: 100vw;
  overflow: hidden;
}

/* 1. Compact Topbar (46px) */
.topbar {
  height: 46px;
  flex-shrink: 0;
  background: var(--surface);
  border-bottom: 1px solid var(--line);
  padding: 0 16px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  z-index: 30;
}
.topbar-left {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}
.brand {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-weight: 650;
  font-size: 14px;
  letter-spacing: -0.02em;
  color: var(--text);
  white-space: nowrap;
}
.brand-mark {
  width: 24px;
  height: 24px;
  border-radius: 6px;
  background: var(--brand);
  color: #dff5b4;
  display: grid;
  place-items: center;
  font-size: 13px;
  font-weight: 700;
  position: relative;
  flex-shrink: 0;
}
.brand-mark::after {
  content: '↗';
  font-size: 9px;
  position: absolute;
  right: 2px;
  top: 1px;
  opacity: 0.85;
}
.topbar-sep {
  width: 1px;
  height: 16px;
  background: var(--line);
  flex-shrink: 0;
}
.topbar-subtitle {
  font-size: 12px;
  color: var(--text-muted);
  white-space: nowrap;
}
.readonly-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: 999px;
  background: #f1f5f9;
  border: 1px solid #e2e8f0;
  color: #475569;
  font-size: 11px;
  font-weight: 500;
  white-space: nowrap;
}
.topbar-right {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.health-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 10px;
  border-radius: 6px;
  background: var(--surface-subtle);
  border: 1px solid var(--line);
  font-size: 11.5px;
  color: var(--text-secondary);
  white-space: nowrap;
  max-width: 100%;
  overflow: hidden;
}
.health-chip:hover {
  border-color: var(--line-strong);
  background: var(--surface-hover);
}
.health-chip.stale {
  background: var(--p0-bg);
  border-color: var(--p0-border);
  color: var(--p0-text);
}
.chip-sep {
  color: var(--text-faint);
}

/* Status Dots & Pulse */
.dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  display: inline-block;
  flex-shrink: 0;
  position: relative;
  background: var(--p3-dot);
}
.dot.attention, .dot.amber { background: var(--p0-dot); }
.dot.failed, .dot.red { background: var(--p1-dot); }
.dot.running, .dot.green { background: var(--p2-dot); }
.dot.idle { background: var(--p3-dot); }
.dot.completed { background: var(--p4-dot); }

.dot.running.pulse::after,
.dot.green.pulse::after {
  content: '';
  position: absolute;
  inset: -3px;
  border-radius: 50%;
  background: rgba(16, 185, 129, 0.32);
  animation: pulse-ring 1.9s cubic-bezier(0.215, 0.61, 0.355, 1) infinite;
}
.app.is-stale .dot.running.pulse::after,
.app.is-stale .dot.green.pulse::after {
  animation: none;
  opacity: 0;
}
.app.is-stale .dot.running {
  background: #94a3b8;
  box-shadow: inset 0 0 0 1.5px #10b981;
}
@keyframes pulse-ring {
  0% { transform: scale(0.75); opacity: 0.9; }
  75%, 100% { transform: scale(1.9); opacity: 0; }
}

/* 2. Stale / Error Degraded Banner */
.stale-banner {
  flex-shrink: 0;
  background: #fffbeb;
  border-bottom: 1px solid #fcd34d;
  color: #92400e;
  padding: 6px 16px;
  font-size: 12px;
  line-height: 1.5;
  white-space: pre-wrap;
  word-break: break-word;
  z-index: 25;
}

/* 3. Persistent Project Coordinators Strip */
.coordinator-strip {
  flex-shrink: 0;
  background: #fbfcfd;
  border-bottom: 1px solid var(--line);
  padding: 6px 16px;
  display: flex;
  align-items: center;
  gap: 10px;
  overflow-x: auto;
  scrollbar-width: none;
}
.coordinator-strip::-webkit-scrollbar { display: none; }
.strip-label {
  font-size: 11px;
  font-weight: 600;
  color: var(--text-muted);
  letter-spacing: 0.03em;
  white-space: nowrap;
  flex-shrink: 0;
}
.coord-list {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: 1;
  min-width: 0;
}
.coord-empty {
  font-size: 11.5px;
  color: var(--text-muted);
}
.coord-pill {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 4px 10px;
  border-radius: 7px;
  background: var(--surface);
  border: 1px solid var(--line);
  font-size: 12px;
  transition: border-color 0.14s ease, background-color 0.14s ease;
  max-width: 340px;
  flex-shrink: 0;
  text-align: left;
}
.coord-pill:hover {
  border-color: var(--line-strong);
  background: var(--surface-hover);
  box-shadow: var(--shadow-sm);
}
.coord-pill.selected {
  border-color: var(--brand-accent);
  background: var(--surface-selected);
  box-shadow: 0 0 0 1px rgba(15, 118, 110, 0.18);
}
.coord-pill.state-attention {
  border-color: var(--p0-border);
  background: #fffdf5;
}
.coord-pill.state-failed {
  border-color: var(--p1-border);
  background: #fffafa;
}
.coord-name {
  font-weight: 600;
  color: var(--text);
  white-space: nowrap;
}
.coord-state {
  font-size: 11px;
  font-weight: 550;
  white-space: nowrap;
}
.coord-state.attention { color: var(--p0-text); }
.coord-state.failed { color: var(--p1-text); }
.coord-state.running { color: var(--p2-text); }
.coord-state.idle { color: var(--p3-text); }
.coord-state.completed { color: var(--p4-text); }
.coord-note {
  font-size: 11px;
  color: var(--text-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 150px;
}
.coord-inspect-hint {
  font-size: 10.5px;
  color: var(--text-faint);
}
.coord-pill:hover .coord-inspect-hint { color: var(--brand-accent); }

/* 4. Compact KPI Filter & Search Bar */
.control-bar {
  flex-shrink: 0;
  background: var(--surface);
  border-bottom: 1px solid var(--line);
  padding: 6px 16px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}
.kpi-filters {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-wrap: wrap;
}
.kpi-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 10px;
  border-radius: 6px;
  border: 1px solid transparent;
  background: transparent;
  font-size: 12px;
  font-weight: 500;
  color: var(--text-secondary);
  transition: background-color 0.12s ease, border-color 0.12s ease, color 0.12s ease;
  white-space: nowrap;
}
.kpi-pill:hover {
  background: var(--surface-hover);
  color: var(--text);
}
.kpi-pill .num {
  font-family: var(--mono);
  font-size: 11.5px;
  font-weight: 650;
  padding: 0 5px;
  border-radius: 4px;
  background: rgba(15, 23, 42, 0.06);
  color: var(--text);
  line-height: 17px;
}
.kpi-pill.active {
  background: var(--text);
  color: #ffffff;
}
.kpi-pill.active .num {
  background: rgba(255, 255, 255, 0.22);
  color: #ffffff;
}
.kpi-pill.sev-attention:not(.active) {
  background: var(--p0-bg);
  border-color: var(--p0-border);
  color: var(--p0-text);
}
.kpi-pill.sev-attention:not(.active) .num {
  background: #fde68a;
  color: #92400e;
}
.kpi-pill.sev-attention.active {
  background: #d97706;
  border-color: #d97706;
  color: #ffffff;
}
.kpi-pill.sev-failed:not(.active) {
  background: var(--p1-bg);
  border-color: var(--p1-border);
  color: var(--p1-text);
}
.kpi-pill.sev-failed:not(.active) .num {
  background: #fecaca;
  color: #991b1b;
}
.kpi-pill.sev-failed.active {
  background: #dc2626;
  border-color: #dc2626;
  color: #ffffff;
}
.kpi-pill.sev-running.active {
  background: #0f766e;
  border-color: #0f766e;
  color: #ffffff;
}

.filter-tools {
  display: flex;
  align-items: center;
  gap: 7px;
  flex-wrap: wrap;
}
.search-box {
  display: flex;
  align-items: center;
  gap: 6px;
  background: var(--surface-subtle);
  border: 1px solid var(--line);
  border-radius: 6px;
  padding: 0 8px;
  height: 29px;
  width: 230px;
}
.search-box:focus-within {
  border-color: var(--brand-accent);
  background: var(--surface);
  box-shadow: 0 0 0 2px rgba(15, 118, 110, 0.1);
}
.search-icon {
  color: var(--text-faint);
  font-size: 15px;
  line-height: 1;
}
.search-box input {
  border: 0;
  outline: 0;
  background: transparent;
  width: 100%;
  font-size: 12px;
  min-width: 0;
}
.search-box input::placeholder { color: var(--text-faint); }
.select-compact {
  height: 29px;
  border: 1px solid var(--line);
  border-radius: 6px;
  background: var(--surface);
  padding: 0 8px;
  font-size: 12px;
  color: var(--text-secondary);
}
.tool-btn {
  height: 29px;
  padding: 0 10px;
  border-radius: 6px;
  border: 1px solid var(--line);
  background: var(--surface);
  font-size: 12px;
  color: var(--text-secondary);
  display: inline-flex;
  align-items: center;
  gap: 5px;
  white-space: nowrap;
}
.tool-btn:hover {
  background: var(--surface-subtle);
  color: var(--text);
  border-color: var(--line-strong);
}
.tool-btn.active {
  background: var(--brand-soft);
  border-color: #a7d7c9;
  color: var(--brand);
  font-weight: 550;
}

/* 5. Master-Detail Workspace */
.workspace {
  flex: 1;
  min-height: 0;
  display: flex;
  position: relative;
  overflow: hidden;
}
.primary-pane {
  flex: 1;
  min-width: 0;
  height: 100%;
  overflow-y: auto;
  overflow-x: hidden;
  padding: 12px 16px 28px;
}

/* Shared Status Badges & Chips */
.status-badge {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 7px;
  border-radius: 5px;
  font-size: 11.5px;
  font-weight: 600;
  white-space: nowrap;
  flex-shrink: 0;
  line-height: 18px;
  border: 1px solid transparent;
}
.status-badge.attention { background: var(--p0-bg); color: var(--p0-text); border-color: var(--p0-border); }
.status-badge.failed { background: var(--p1-bg); color: var(--p1-text); border-color: var(--p1-border); }
.status-badge.running { background: var(--p2-bg); color: var(--p2-text); border-color: var(--p2-border); }
.status-badge.idle { background: var(--p3-bg); color: var(--p3-text); border-color: var(--p3-border); font-weight: 500; }
.status-badge.completed { background: var(--p4-bg); color: var(--p4-text); border-color: var(--p4-border); font-weight: 500; }
.status-sub {
  font-size: 10.5px;
  font-weight: 500;
  opacity: 0.88;
}
.status-icon {
  font-size: 11px;
  line-height: 1;
}
.stale-micro {
  font-size: 10px;
  font-family: var(--mono);
  color: #b45309;
  background: #fef3c7;
  padding: 0 4px;
  border-radius: 3px;
  margin-left: 3px;
  white-space: nowrap;
}

.project-chip {
  display: inline-flex;
  align-items: center;
  padding: 1px 7px;
  border-radius: 4px;
  background: #f1f5f9;
  border: 1px solid #e2e8f0;
  color: #334155;
  font-size: 11px;
  font-weight: 500;
  white-space: nowrap;
  max-width: 140px;
  overflow: hidden;
  text-overflow: ellipsis;
}
.source-chip {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  font-size: 11px;
  color: var(--text-muted);
  white-space: nowrap;
}
.identity-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-family: var(--mono);
  font-size: 10.5px;
  color: #475569;
  background: #f8fafc;
  border: 1px solid #e2e8f0;
  padding: 1px 6px;
  border-radius: 4px;
  white-space: nowrap;
}
.time-cell {
  text-align: right;
  font-family: var(--mono);
  font-size: 11px;
  color: var(--text-muted);
  white-space: nowrap;
}

/* Scheme B Urgency-Tiered 2-Column Layout */
.scheme-b-grid {
  display: grid;
  grid-template-columns: minmax(340px, 41%) minmax(0, 1fr);
  gap: 12px;
  align-items: start;
}
.workspace.drawer-open .scheme-b-grid {
  grid-template-columns: minmax(280px, 44%) minmax(0, 1fr);
}
.triage-col {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
}
.lane-card {
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: var(--radius-lg);
  overflow: hidden;
  box-shadow: var(--shadow-sm);
}
.lane-card.lane-urgent {
  border-color: #f3d49b;
}
.lane-header {
  padding: 8px 12px;
  background: #f8fafc;
  border-bottom: 1px solid var(--line);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.lane-card.lane-urgent .lane-header {
  background: linear-gradient(90deg, #fffbeb 0%, #fef2f2 100%);
  border-bottom-color: #fde68a;
}
.lane-title {
  display: flex;
  align-items: center;
  gap: 7px;
  font-size: 12px;
  font-weight: 650;
  color: var(--text);
  min-width: 0;
}
.lane-count {
  font-family: var(--mono);
  font-size: 11px;
  font-weight: 650;
  padding: 1px 6px;
  border-radius: 999px;
  background: rgba(15, 23, 42, 0.07);
  color: var(--text);
  flex-shrink: 0;
}
.lane-sub {
  font-size: 11px;
  color: var(--text-muted);
  white-space: nowrap;
}

/* Urgent Alert Rows (Left Column) */
.urgent-item {
  width: 100%;
  text-align: left;
  padding: 9px 12px;
  border-bottom: 1px solid #eef1f5;
  display: flex;
  flex-direction: column;
  gap: 4px;
  transition: background-color 0.12s ease;
  position: relative;
}
.urgent-item:last-child { border-bottom: 0; }
.urgent-item:hover { background: var(--surface-hover); }
.urgent-item.sev-attention { box-shadow: inset 3px 0 0 var(--p0-bar); }
.urgent-item.sev-failed { box-shadow: inset 3px 0 0 var(--p1-bar); }
.urgent-item.selected {
  background: var(--surface-selected);
  box-shadow: inset 3px 0 0 var(--brand-accent);
}
.urgent-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.urgent-top-left {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  flex-wrap: wrap;
}
.urgent-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.urgent-parent {
  font-size: 11px;
  color: var(--text-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.urgent-reason {
  font-size: 12px;
  line-height: 1.45;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  word-break: break-word;
}
.urgent-reason.attention { color: #92400e; }
.urgent-reason.failed { color: #991b1b; }
.urgent-dest {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11px;
  color: var(--brand-accent);
  background: #f0fdfa;
  border: 1px solid #ccfbf1;
  padding: 2px 7px;
  border-radius: 4px;
  width: fit-content;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  margin-top: 2px;
}

/* Compact Rows (Right Column: Running / Idle / Archived) */
.compact-row {
  width: 100%;
  text-align: left;
  padding: 7px 12px;
  border-bottom: 1px solid #eef1f5;
  display: grid;
  grid-template-columns: max-content minmax(0, 1fr) auto 58px;
  align-items: center;
  gap: 10px;
  transition: background-color 0.1s ease;
}
.workspace.drawer-open .compact-row {
  grid-template-columns: max-content minmax(0, 1fr) 56px;
}
.workspace.drawer-open .compact-row .compact-row-proj {
  display: none;
}
.compact-row:last-child { border-bottom: 0; }
.compact-row:hover { background: var(--surface-hover); }
.compact-row.selected {
  background: var(--surface-selected);
  box-shadow: inset 3px 0 0 var(--brand-accent);
}
.compact-row.archived-row {
  opacity: 0.78;
}
.compact-row.archived-row:hover,
.compact-row.archived-row.selected {
  opacity: 1;
}
.compact-row-badge {
  display: flex;
  align-items: center;
  min-width: 0;
}
.compact-row-main {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
}
.compact-row-title {
  font-size: 12.5px;
  font-weight: 560;
  color: var(--text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.compact-row-sub {
  font-size: 11.5px;
  color: var(--text-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* Archived Collapsible Section */
.secondary-section {
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: var(--radius-lg);
  overflow: hidden;
  box-shadow: var(--shadow-sm);
}
.secondary-section > summary {
  list-style: none;
  cursor: pointer;
  padding: 8px 12px;
  background: #f8fafc;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  font-size: 12px;
  font-weight: 600;
  color: var(--text-secondary);
  user-select: none;
}
.secondary-section > summary::-webkit-details-marker { display: none; }
.secondary-section > summary:hover { background: #f1f5f9; color: var(--text); }
.secondary-section[open] > summary { border-bottom: 1px solid var(--line); }
.sec-sum-left { display: flex; align-items: center; gap: 7px; }
.sec-note { font-size: 11px; font-weight: 400; color: var(--text-muted); }

.empty-box {
  padding: 24px 16px;
  text-align: center;
  color: var(--text-muted);
  font-size: 12.5px;
}
.empty-box-dashed {
  border: 1px dashed var(--line);
  border-radius: var(--radius-md);
}

/* 6. Right Slide-over Inspector Drawer */
.drawer-backdrop {
  display: none;
  position: fixed;
  inset: 0;
  background: rgba(15, 23, 42, 0.28);
  z-index: 38;
}
.drawer {
  width: var(--drawer-width);
  max-width: 92vw;
  min-width: 400px;
  flex-shrink: 0;
  background: var(--surface);
  border-left: 1px solid var(--line-strong);
  box-shadow: var(--shadow-drawer);
  display: flex;
  flex-direction: column;
  height: 100%;
  position: relative;
  z-index: 40;
}
.drawer.closed { display: none; }
.drawer-resizer {
  position: absolute;
  left: -4px;
  top: 0;
  bottom: 0;
  width: 8px;
  cursor: col-resize;
  z-index: 45;
}
.drawer-resizer:hover::after,
.drawer-resizer.dragging::after {
  content: '';
  position: absolute;
  left: 3px;
  top: 0;
  bottom: 0;
  width: 2px;
  background: var(--brand-accent);
}

.drawer-header {
  flex-shrink: 0;
  padding: 12px 16px 10px;
  border-bottom: 1px solid var(--line);
  background: var(--surface);
}
.drawer-breadcrumbs {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 6px;
}
.crumb-trail {
  display: flex;
  align-items: center;
  gap: 5px;
  font-size: 11px;
  color: var(--text-muted);
  min-width: 0;
  overflow: hidden;
}
.crumb-link {
  color: var(--brand-accent);
  font-weight: 550;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 210px;
  padding: 1px 4px;
  border-radius: 4px;
}
.crumb-link:hover { background: var(--surface-hover); }
.drawer-header-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}
.icon-btn {
  height: 26px;
  padding: 0 8px;
  border-radius: 5px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 11px;
  color: var(--text-secondary);
  border: 1px solid var(--line);
  background: var(--surface);
}
.icon-btn:hover { background: var(--surface-hover); color: var(--text); border-color: var(--line-strong); }
.icon-btn-close {
  width: 26px;
  padding: 0;
}
.drawer-title {
  margin: 0;
  font-size: 15px;
  font-weight: 650;
  line-height: 1.4;
  color: var(--text);
  word-break: break-word;
}
.drawer-meta-strip {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px 10px;
  margin-top: 7px;
  font-size: 11.5px;
  color: var(--text-muted);
}
.meta-code {
  font-family: var(--mono);
  font-size: 10.5px;
  color: var(--text-muted);
}
.source-ext-link {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  color: var(--brand-accent);
  font-weight: 500;
}
.source-ext-link:hover { text-decoration: underline; }

/* Read-only Action Guidance Banner */
.guidance-banner {
  flex-shrink: 0;
  margin: 8px 16px 0;
  padding: 9px 11px;
  border-radius: var(--radius-md);
  font-size: 12px;
  line-height: 1.5;
}
.guidance-banner.attention {
  background: #fffbeb;
  border: 1px solid #fcd34d;
  color: #78350f;
}
.guidance-banner.failed {
  background: #fef2f2;
  border: 1px solid #fecaca;
  color: #7f1d1d;
}
.guidance-banner.stale-history {
  background: #f8fafc;
  border: 1px solid #cbd5e1;
  color: #334155;
}
.guidance-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-weight: 650;
  margin-bottom: 4px;
}
.guidance-meta {
  font-family: var(--mono);
  font-size: 10.5px;
  font-weight: 500;
}
.guidance-body {
  margin: 0 0 6px;
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 76px;
  overflow-y: auto;
  font-size: 11.5px;
  line-height: 1.5;
}
.guidance-body-compact {
  margin-bottom: 0;
}
.guidance-dest-list {
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.guidance-dest-box {
  background: rgba(255, 255, 255, 0.85);
  border: 1px solid rgba(180, 83, 9, 0.25);
  border-radius: 6px;
  padding: 5px 8px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.guidance-banner.failed .guidance-dest-box {
  border-color: rgba(185, 28, 28, 0.25);
}
.guidance-dest-info {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
}
.guidance-dest-label {
  font-size: 10.5px;
  font-weight: 600;
  color: var(--text-secondary);
}
.guidance-dest-target {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.guidance-actions {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-shrink: 0;
}
.dest-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px 7px;
  border-radius: 5px;
  background: #ffffff;
  border: 1px solid #d97706;
  color: #92400e;
  font-size: 11px;
  font-weight: 560;
  white-space: nowrap;
}
.dest-btn:hover { background: #fef3c7; }
.guidance-banner.failed .dest-btn {
  border-color: #dc2626;
  color: #991b1b;
}
.guidance-banner.failed .dest-btn:hover { background: #fee2e2; }
.readonly-note {
  margin-top: 6px;
  font-size: 10.5px;
  opacity: 0.9;
}

/* Sibling / Coordinator Member Switcher */
.member-switcher {
  flex-shrink: 0;
  padding: 7px 16px;
  border-bottom: 1px solid var(--line);
  background: #fbfcfd;
  display: flex;
  align-items: center;
  gap: 6px;
  overflow-x: auto;
  scrollbar-width: none;
}
.member-switcher::-webkit-scrollbar { display: none; }
.member-switcher-label {
  font-size: 11px;
  color: var(--text-muted);
  white-space: nowrap;
}
.member-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 8px;
  border-radius: 5px;
  border: 1px solid var(--line);
  background: var(--surface);
  font-size: 11.5px;
  color: var(--text-secondary);
  white-space: nowrap;
  flex-shrink: 0;
}
.member-chip:hover { border-color: var(--line-strong); color: var(--text); }
.member-chip.active {
  background: var(--brand);
  border-color: var(--brand);
  color: #ffffff;
}

/* Drawer Tabs */
.drawer-tabs {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 16px;
  border-bottom: 1px solid var(--line);
  background: var(--surface);
  gap: 8px;
}
.tab-list {
  display: flex;
  align-items: stretch;
  gap: 16px;
}
.d-tab {
  padding: 9px 2px;
  font-size: 12.5px;
  font-weight: 500;
  color: var(--text-muted);
  border-bottom: 2px solid transparent;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  white-space: nowrap;
}
.d-tab:hover { color: var(--text); }
.d-tab.active {
  color: var(--brand);
  font-weight: 650;
  border-bottom-color: var(--brand-accent);
}
.tab-badge {
  font-family: var(--mono);
  font-size: 10px;
  padding: 0 5px;
  border-radius: 999px;
  background: #eef2f6;
  color: var(--text-secondary);
  line-height: 16px;
}
.tab-badge.err { background: var(--p1-bg); color: var(--p1-text); }

/* Live Tail Toolbar & Scroll Area */
.stream-toolbar {
  flex-shrink: 0;
  padding: 6px 16px;
  background: #f9fafb;
  border-bottom: 1px solid var(--line);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.stream-filters {
  display: flex;
  align-items: center;
  gap: 3px;
  flex-wrap: wrap;
}
.sf-btn {
  padding: 3px 8px;
  border-radius: 5px;
  font-size: 11px;
  font-weight: 500;
  color: var(--text-muted);
}
.sf-btn:hover { background: #edf1f5; color: var(--text); }
.sf-btn.active {
  background: #e2e8f0;
  color: var(--text);
  font-weight: 600;
}
.stream-controls {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 11px;
  color: var(--text-muted);
}
.follow-indicator {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 7px;
  border-radius: 4px;
  font-size: 11px;
  font-weight: 550;
}
.follow-indicator.following { background: var(--p2-bg); color: var(--p2-text); }
.follow-indicator.paused { background: var(--p0-bg); color: var(--p0-text); }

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
  padding: 12px 16px 28px;
  scroll-behavior: auto;
}
.drawer-scroll:focus-visible {
  outline: 2px solid #8eb5a3;
  outline-offset: -3px;
}

.jump-latest-btn {
  position: absolute;
  left: 50%;
  bottom: 14px;
  transform: translateX(-50%);
  z-index: 20;
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 7px 14px;
  border-radius: 999px;
  background: var(--brand);
  color: #ffffff;
  font-size: 12px;
  font-weight: 600;
  box-shadow: var(--shadow-float);
  border: 1px solid rgba(255, 255, 255, 0.14);
}
.jump-latest-btn:hover { background: #142c26; }
.jump-latest-count {
  background: #10b981;
  color: #052e16;
  font-family: var(--mono);
  font-size: 10.5px;
  font-weight: 700;
  padding: 0 6px;
  border-radius: 999px;
  line-height: 17px;
}

/* Turn Grouping, Collapsed Tool Calls & Narrative Blocks */
.turn-block {
  margin-bottom: 14px;
}
.turn-block:last-child { margin-bottom: 0; }
.turn-header {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 7px;
  font-size: 11px;
  color: var(--text-muted);
}
.turn-pill {
  font-family: var(--mono);
  font-size: 10.5px;
  font-weight: 650;
  color: var(--text-secondary);
  background: #eef2f6;
  padding: 1px 6px;
  border-radius: 4px;
}
.turn-line {
  flex: 1;
  height: 1px;
  background: var(--line);
}
.turn-time {
  font-family: var(--mono);
  font-size: 10.5px;
  color: var(--text-faint);
}

.log-meta-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 4px;
  font-size: 11px;
  color: var(--text-muted);
}
.log-kind-tag {
  font-weight: 600;
  font-size: 11px;
}
.log-text {
  font-size: 12.5px;
  line-height: 1.65;
  color: #334155;
  white-space: pre-wrap;
  word-break: break-word;
}
.log-input {
  background: #f8fafc;
  border: 1px solid #e2e8f0;
  border-left: 3px solid #94a3b8;
  border-radius: 6px;
  padding: 8px 11px;
  margin-bottom: 8px;
}
.log-phase {
  margin: 6px 0;
  padding: 5px 10px;
  border-radius: 5px;
  background: #f8fafc;
  border: 1px solid #edf1f5;
  font-size: 11.5px;
  color: var(--text-secondary);
}
.tool-group {
  margin: 6px 0 8px;
  border: 1px solid #e7ecf2;
  border-radius: 6px;
  background: #fafbfc;
  overflow: hidden;
}
.tool-group > summary {
  list-style: none;
  cursor: pointer;
  padding: 5px 10px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 11.5px;
  color: var(--text-muted);
  user-select: none;
}
.tool-group > summary::-webkit-details-marker { display: none; }
.tool-group > summary:hover { background: #f1f5f9; color: var(--text-secondary); }
.tool-sum-left {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  overflow: hidden;
}
.tool-caret {
  font-size: 10px;
  color: var(--text-faint);
  flex-shrink: 0;
}
.tool-group[open] .tool-caret { transform: rotate(90deg); display: inline-block; }
.tool-sum-label {
  white-space: nowrap;
  flex-shrink: 0;
}
.tool-sum-names {
  font-family: var(--mono);
  font-size: 11px;
  color: #64748b;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.tool-meta-tag {
  font-family: var(--mono);
  font-size: 10px;
  color: var(--text-faint);
  white-space: nowrap;
}
.tool-list {
  border-top: 1px solid #edf1f5;
  padding: 4px 10px 6px;
  background: #ffffff;
}
.tool-row {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  gap: 8px;
  align-items: baseline;
  padding: 4px 0;
  border-bottom: 1px dashed #eef1f5;
  font-size: 11.5px;
}
.tool-row:last-child { border-bottom: 0; }
.tool-badge {
  font-family: var(--mono);
  font-size: 10.5px;
  color: #475569;
  background: #f1f5f9;
  padding: 1px 5px;
  border-radius: 3px;
  white-space: nowrap;
}
.tool-desc {
  font-family: var(--mono);
  font-size: 11px;
  color: #334155;
  word-break: break-all;
}
.tool-time {
  font-family: var(--mono);
  font-size: 10px;
  color: var(--text-faint);
  white-space: nowrap;
}

.log-narrative {
  margin: 8px 0;
  padding: 10px 13px;
  background: #ffffff;
  border: 1px solid #e6ebf1;
  border-left: 3px solid var(--brand-accent);
  border-radius: 7px;
  box-shadow: 0 1px 2px rgba(15, 23, 42, 0.02);
}
.log-narrative .log-kind-tag { color: var(--brand-accent); }
.narrative-body {
  font-size: 13px;
  line-height: 1.7;
  color: var(--text);
  white-space: pre-wrap;
  word-break: break-word;
}
.log-output {
  margin: 10px 0;
  padding: 12px 14px;
  background: linear-gradient(180deg, #f6fdfb 0%, #ffffff 100%);
  border: 1px solid #a7dfd0;
  border-left: 3.5px solid #059669;
  border-radius: 8px;
}
.log-output .log-kind-tag { color: #047857; }
.log-alert {
  margin: 8px 0;
  padding: 10px 12px;
  border-radius: 7px;
  font-size: 12.5px;
  line-height: 1.6;
}
.log-alert.waiting {
  background: var(--p0-bg);
  border: 1px solid var(--p0-border);
  border-left: 3px solid var(--p0-dot);
  color: #78350f;
}
.log-alert.blocker {
  background: var(--p1-bg);
  border: 1px solid var(--p1-border);
  border-left: 3px solid var(--p1-dot);
  color: #7f1d1d;
}

/* Drawer Footer */
.drawer-footer {
  flex-shrink: 0;
  height: 32px;
  padding: 0 16px;
  border-top: 1px solid var(--line);
  background: #f8fafc;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  font-size: 11px;
  color: var(--text-muted);
}

/* Business Overview, Messages, Diagnostics & Metadata Cards */
.kv-card {
  background: var(--surface-subtle);
  border: 1px solid var(--line);
  border-radius: var(--radius-md);
  padding: 11px 13px;
  margin-bottom: 12px;
}
.kv-card-title {
  font-size: 11.5px;
  font-weight: 650;
  color: var(--text-secondary);
  margin: 0 0 8px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.kv-source-body {
  font-size: 12.5px;
  line-height: 1.65;
  color: #1e293b;
  white-space: pre-wrap;
  word-break: break-word;
}
.kv-note {
  font-size: 11.5px;
  color: var(--text-muted);
  margin-top: 8px;
}
.attachment-list {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 8px;
}
.ref-pill {
  font-family: var(--mono);
  font-size: 11px;
  color: #065f46;
  background: #ecfdf5;
  border: 1px solid #a7f3d0;
  padding: 2px 7px;
  border-radius: 4px;
}
.raw-state-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 8px;
}
.raw-state-box {
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: 6px;
  padding: 7px 9px;
}
.raw-state-box span {
  display: block;
  font-size: 10.5px;
  color: var(--text-muted);
  margin-bottom: 2px;
}
.raw-state-box strong {
  font-family: var(--mono);
  font-size: 11.5px;
  color: var(--text);
  word-break: break-word;
}
.meta-dl {
  display: grid;
  grid-template-columns: 112px minmax(0, 1fr);
  gap: 7px 10px;
  margin: 0;
  font-size: 12px;
}
.meta-dl dt { color: var(--text-muted); }
.meta-dl dd {
  margin: 0;
  font-family: var(--mono);
  font-size: 11.5px;
  color: var(--text);
  word-break: break-all;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}
.meta-dl dd.prose-dd {
  font-family: var(--sans);
  white-space: pre-wrap;
  word-break: break-word;
  display: block;
}
.copy-mini {
  font-family: var(--sans);
  font-size: 10.5px;
  color: var(--text-muted);
  padding: 1px 6px;
  border-radius: 4px;
  border: 1px solid var(--line);
  background: var(--surface);
  flex-shrink: 0;
}
.copy-mini:hover { color: var(--brand-accent); border-color: var(--brand-accent); }

.biz-section-head {
  margin-bottom: 8px;
  font-size: 12px;
  font-weight: 650;
  color: var(--text-secondary);
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
}
.biz-section-hint {
  font-weight: 400;
  font-size: 11px;
  color: var(--text-muted);
}
.biz-worker-card {
  width: 100%;
  text-align: left;
  border: 1px solid var(--line);
  border-radius: 7px;
  background: var(--surface);
  padding: 9px 11px;
  margin-bottom: 7px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.biz-worker-card:hover { border-color: var(--brand-accent); background: var(--surface-selected); }
.biz-worker-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.biz-worker-title {
  font-weight: 600;
  font-size: 13px;
  color: var(--text);
}
.biz-worker-sub {
  font-size: 12px;
  color: var(--text-secondary);
  word-break: break-word;
}

.msg-item {
  border: 1px solid var(--line);
  border-radius: 7px;
  padding: 9px 11px;
  margin-bottom: 8px;
  background: var(--surface);
}
.msg-item.out { background: #fbfefc; border-color: #d6ebe3; }
.msg-head {
  display: flex;
  justify-content: space-between;
  gap: 8px;
  font-size: 11px;
  color: var(--text-muted);
  margin-bottom: 5px;
}
.msg-body {
  font-size: 12.5px;
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-word;
  color: var(--text);
}
.diag-item {
  border: 1px solid #fecaca;
  background: #fffafa;
  border-radius: 7px;
  padding: 9px 11px;
  margin-bottom: 8px;
  font-family: var(--mono);
  font-size: 11.5px;
  line-height: 1.6;
  color: #991b1b;
  white-space: pre-wrap;
  word-break: break-word;
}
.diag-item time {
  display: block;
  font-size: 10.5px;
  color: var(--text-muted);
  margin-bottom: 4px;
}

/* Runtime Heartbeat Popover */
.popover {
  position: fixed;
  top: 50px;
  right: 16px;
  width: 340px;
  max-width: calc(100vw - 32px);
  background: var(--surface);
  border: 1px solid var(--line-strong);
  border-radius: var(--radius-lg);
  box-shadow: 0 12px 32px rgba(15, 23, 42, 0.14);
  padding: 12px 14px;
  z-index: 60;
  font-size: 12px;
}
.popover h4 {
  margin: 0 0 10px;
  font-size: 13px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.popover-note {
  margin: 10px 0 4px;
  font-size: 11px;
  color: var(--text-muted);
  line-height: 1.5;
}
.popover-path {
  display: block;
  font-family: var(--mono);
  font-size: 10.5px;
  color: var(--text-secondary);
  word-break: break-all;
}

/* Toast */
.toast {
  position: fixed;
  bottom: 18px;
  left: 50%;
  transform: translateX(-50%);
  background: #0f172a;
  color: #ffffff;
  font-size: 12px;
  padding: 7px 14px;
  border-radius: 7px;
  box-shadow: 0 8px 24px rgba(15, 23, 42, 0.25);
  z-index: 90;
  pointer-events: none;
  opacity: 0;
  transition: opacity 0.16s ease;
}
.toast.show { opacity: 1; }

/* Responsive Collapse */
@media (max-width: 1280px) {
  .workspace.drawer-open .scheme-b-grid {
    grid-template-columns: 1fr;
  }
}
@media (max-width: 1120px) {
  .scheme-b-grid {
    grid-template-columns: 1fr;
  }
}
@media (max-width: 960px) {
  .topbar-subtitle { display: none; }
  .drawer {
    position: fixed;
    top: 46px;
    right: 0;
    bottom: 0;
    width: min(560px, 94vw) !important;
    min-width: 0;
  }
  .drawer-backdrop.open { display: block; }
  .compact-row {
    grid-template-columns: max-content minmax(0, 1fr) 56px;
  }
  .compact-row .compact-row-proj { display: none; }
}
@media (max-width: 640px) {
  .search-box { width: 100%; }
  .raw-state-grid { grid-template-columns: 1fr; }
}
`;
