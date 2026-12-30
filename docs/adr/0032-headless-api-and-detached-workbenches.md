# 0032. Headless Control-Plane API and Detached Workbench Projects

## Status

Accepted (supersedes the single-process embedded HTML/CSS/JS asset serving in [ADR 0016](0016-project-dashboard-boundaries.md) and extends [ADR 0031](0031-supervisory-workbench-architecture.md) to support multiple independent frontends).

## Context

The supervisory control and decision triage workbench has grown into a substantial interactive frontend alongside the durable actor control plane. Future workflows require building multiple specialized dashboards (for example, supervisory triage, 2.5D studio views, or lightweight operations clients) against the same running Agent Loop runtime.

Keeping embedded HTML/CSS/JS template strings inside the control-plane repository created three constraints.

1. Multiple dashboards cannot evolve independently when UI assets, styles, tests, and build toolchains are coupled to the control-plane repo.
2. The control-plane HTTP server enforced strict same-origin-only access and served bundled static assets directly, preventing detached frontend projects from connecting cleanly.
3. Moving query aggregation or write-gate enforcement out of the control plane would break access to in-process live state (bounded live execution buffers, Watchdog stall states, Worker physical-node slot queues) and weaken fencing and idempotency guarantees.

## Decision

1. Headless control-plane API (`agent-loop`).
   - Remove embedded HTML, CSS, and browser JS assets from `agent-loop`. The HTTP server operates strictly in `api-only` mode and returns `404` for `/`, `/app.css`, and `/app.js`.
   - Keep read-model aggregation (`ProjectDashboardReader`, `view-model.ts`, `LiveExecution`), SSE streaming (`/api/events`), and fenced idempotent command execution (`WorkbenchCommandService`) inside `agent-loop` so every external dashboard shares one source of truth and one write safety boundary.
   - Add `GET /api/meta` for protocol version (`apiVersion: 1`), mode (`api-only`), and read/write capability negotiation.
   - Add reloadable `dashboard.allowedOrigins` CORS allowlist configuration (default `[]`, preserving strict same-origin default) with `OPTIONS` preflight support so detached dashboards can connect directly or via a lightweight same-origin proxy.
   - Publish the formal multi-dashboard contract in [docs/api/control-plane-api.md](../api/control-plane-api.md).

2. Detached frontend projects.
   - Move dashboard frontends into standalone repositories (such as `agent-loop-workbench` and `agent-loop-office`) that serve static bundles and proxy `/api/*` to the control plane over the same origin, or connect directly through `dashboard.allowedOrigins`.

## Consequences

- `agent-loop` stays focused on durable actor orchestration, adapters, relational storage, and the versioned HTTP/SSE control-plane API with zero frontend build dependencies.
- Multiple independent dashboards can connect simultaneously to one running `agent-loop` instance without duplicating SQLite reads or write fencing logic.
- Local operations manage the control-plane API (`:8787`) and any detached dashboard UI (`:8788`, `:8789`) as separate processes.
