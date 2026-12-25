# 0031. Supervisory Control & Decision Triage Workbench Architecture

## Status

Accepted (supersedes the read-only-only assumption in [ADR 0016](0016-project-dashboard-boundaries.md) when mounted with interactive workbench commands; preserves ADR 0028 layering and ADR 0030 Worker Feishu retirement).

> **Partial supersession note**: The Schema v7 zero-migration heuristic status derivation in this ADR is superseded by [ADR 0032](0032-project-management-tools-and-state-model.md). Workbench cards now read the unified declared-plus-derived business task state model, support four closure outcomes, and enforce the same four system invariants as coordinator tools. The L1/L2/L3 progressive disclosure layout and on-demand SSE architecture remain in effect.

## Context

Following [ADR 0030](0030-retire-worker-task-groups.md), all Worker native approvals/permissions and direct follow-ups moved exclusively to the Agent Loop workbench, while Watchdog stall detection and per-route Worker concurrency slot queueing became first-class runtime states.

However, the previous workbench layout still followed an interactive AI chat and log-streaming terminal paradigm:

- Opening the page dropped the owner directly into a project coordinator's raw log stream and bottom chat composer, hiding global portfolio visibility.
- Actionable interrupts (`ProjectDecision`, native approvals, uncertain delivery barriers, Watchdog hard stalls, and awaiting-acceptance business tasks) were scattered across individual actors.
- Heterogeneous non-running states (slot queued, awaiting dispatch, scheduled reminder, awaiting acceptance, Watchdog interrupted) were conflated under a generic "待命" (`idle`) bucket.
- Raw AI thinking/tool narratives dominated summaries and always-on SSE streams created visual noise.

## Decision

1. **Three-Level Progressive Disclosure (`Overview First → Zoom & Filter → Details-on-Demand`)**:
   - **L1 Full-Width Single Canvas (Default Home, Zero Permanent Sidebars, Zero SSE)**: A single MECE task portfolio covering all formal business tasks, unassociated standalone Workers, and actionable project-level coordinator items (unassociated project decisions, coordinator native approvals, coordinator incidents), paired with a 6-state KPI strip, filter/search bar, and `Status-Grouped List` ↔ `5-Column State Board` toggle.
   - **Inline Self-Contained Decision Expansion & Rapid Clear**: Clicking an actionable row expands a self-contained decision/approval/incident/acceptance panel directly beneath that row (eliminating duplicate sidebars), with a topbar `连续清空待办` mode that advances inline from one item to the next.
   - **L2 On-Demand Slide-Over Drawer (Zero SSE)**: Displays structured status summary, collapsible goal, Workers with live Schema v7 Todo plans and Watchdog linkage, clean milestones/external reports (excluding raw thinking narratives, internal chatter, and tool calls), and a single-line collapsed quick command bar with per-target draft isolation.
   - **L3 Diagnostics & Execution Trace (On-Demand SSE)**: Connects `/api/events` SSE only when explicitly switched to the L3 diagnostics tab and disconnects immediately upon leaving L3 or closing the drawer. Hosts execution timeline with collapsed tool groups, reverse-cursor history pagination, delivery audit, Watchdog details, and manual actor controls (`release_uncertain`, `interrupt`, `pause`, `resume`).

2. **Six Orthogonal Supervisory States & Decision-Oriented Read Model (Schema v7 Zero Migration)**:
   - Introduce `SupervisoryStatus` (`needs_decision`, `blocked`, `pending_acceptance`, `in_progress`, `queued_waiting`, `archived`) and `DecisionSummary` without migrating SQLite (`SCHEMA_VERSION = 7`) and without breaking legacy `operational`/`rollup` API contracts.
   - Preserve `actor_pending_requests.observed_at` across repeated task saves so approval aging reflects true wait duration.
   - Expose read-only `WorkerSlotStatusSource` in `src/domain.ts` (preserving [ADR 0028](0028-actor-control-plane-and-relational-storage.md) so `src/dashboard/` never imports `src/control/`) and project live slot queueing and async workbench write receipts (`recentReceipts`) in `/api/snapshot?view=workbench`.
   - Enrich 409 conflict responses with the latest persisted `decision` / `businessTask` / `approval` record so concurrent Feishu/workbench actions converge cleanly in-place.

3. **Calm Technology & High-Performance HMI Visual Discipline**:
   - Keep `in_progress`, `queued_waiting`, and `archived` quiet with low-saturation styling and zero default auto-scroll.
   - Reserve high-contrast warning/error/info accents strictly for human decisions, native approvals, blockers/stalls, and awaiting acceptance.

## Consequences

- Owners can assess every work unit and clear all human interrupts in one full-width screen without reading AI logs or switching across duplicated lists.
- SSE fan-out and DOM rendering cost drop to zero during normal supervisory monitoring; polling uses 2s ETag/304 snapshots without disturbing active inline inputs.
- Read-only standalone dashboard mode remains supported by disabling mutation controls while keeping full L1/L2/L3 inspection intact.
