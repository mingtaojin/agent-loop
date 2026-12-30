# Agent Loop 控制平面 HTTP / SSE API 契约（v1）

本文档定义 Agent Loop 控制平面面向外部多套独立看板与工作台（例如 `agent-loop-workbench` 与 `agent-loop-office`）提供的正式 HTTP 与 SSE 接口契约。

控制平面以纯无界面 API 服务（`api-only`）运行，不再内嵌任何前端 HTML/CSS/JS 资源。外部看板通过本契约读取统一聚合视图、按需订阅实时执行流，并通过幂等与栅栏保护的命令接口触发控制平面写操作。

## 1. 连接方式、安全与跨域

- 默认监听地址为 `0.0.0.0:8787`（通过 `config.json` 中 `dashboard.host`、`dashboard.port` 配置）。
- Host 白名单校验仅允许监听地址对应的本机环回地址（`127.0.0.1`、`localhost`）及 `0.0.0.0` 模式下的本机主机名与非环回 IPv4 地址，防止 DNS Rebinding。
- 推荐的两种接入模式如下。
  1. 同源反向代理（推荐用于常驻独立看板服务）。由看板自身轻量服务托管静态资源并将 `/api/*` 转发至本机 `http://127.0.0.1:8787`（重写上游 `Host` 并保持流式转发 SSE），浏览器端全程同源零跨域开销。
  2. 跨域直连（适合本地多看板并行开发或纯静态看板）。在 `config.json` 配置可热更新的 `dashboard.allowedOrigins`：
     ```json
     {
       "dashboard": {
         "host": "0.0.0.0",
         "port": 8787,
         "allowedOrigins": [
           "http://127.0.0.1:8788",
           "http://localhost:5173"
         ]
       }
     }
     ```
     - 每项必须为精确 `http://` 或 `https://` Origin（不含路径与尾部斜杠），或使用 `"*"` 允许任意 Origin（仅建议局域网开发环境使用）。
     - 命中白名单的跨域请求及 `OPTIONS` 预检会自动附加 `Access-Control-Allow-Origin`、`Access-Control-Allow-Methods`、`Access-Control-Allow-Headers`、`Access-Control-Expose-Headers` 与 `Vary: origin`。
- 只读模式与交互模式通过 `/api/meta` 中的 `interactive` 字段区分。只读模式下所有 `POST` 写端点返回 `405`（`Allow: GET`）。
- 已移除的旧页面路由 `/`、`/app.css`、`/app.js` 在纯 API 模式下均返回 `404`。

## 2. 读接口（GET）

### 2.1 `GET /api/meta` 服务元信息与能力协商

客户端启动或健康检查时可优先请求本接口，用于校验协议版本与读写能力开关。

```json
{
  "service": "agent-loop",
  "apiVersion": 1,
  "mode": "api-only",
  "interactive": true,
  "capabilities": {
    "snapshot": true,
    "workbenchView": true,
    "taskDetail": true,
    "businessTaskDetail": true,
    "historyPagination": true,
    "sseEvents": true,
    "projectRules": true,
    "triageIssues": true,
    "approvals": true,
    "decisions": true,
    "actorControl": true,
    "businessLifecycle": true,
    "coordinatorMessages": true,
    "workerMessages": true,
    "reasoningEffort": true,
    "projectRuleMutations": true
  },
  "endpoints": {
    "meta": "/api/meta",
    "snapshot": "/api/snapshot",
    "projects": "/api/projects",
    "events": "/api/events"
  },
  "cors": {
    "enabled": false
  }
}
```

### 2.2 `GET /api/snapshot` 全局快照与增量协商

支持查询参数或请求头指定视图模式。

- `?view=full`（默认）返回完整 `tasks`、`projects`、`businessTasks`、`unassociatedWorkers`、`decisions`、`supervisory`、`diagnostics`、`runtime`、`interactive`、`now`。
- `?view=workbench`（或请求头 `X-Dashboard-View: workbench`）返回面向高层监督总览的精简快照。

ETag 与 304 协商规则如下。

- 响应返回 `ETag`、`X-Dashboard-Now` 及（存在心跳时）`X-Dashboard-Runtime-Last-Seen`。
- 客户端携带 `If-None-Match: <etag>` 时，若底层数据库版本、实时计划版本、看门狗版本、物理节点槽位版本及心跳摘要均未变化，服务端返回 `304 Not Modified`。
- 建议客户端按 `2000ms` 周期做 ETag 轮询，不在总览页长期挂载 SSE。

### 2.3 项目、规则与分诊只读接口

- `GET /api/projects` 返回托管协调项目列表。
- `GET /api/projects/:projectId` 返回单个项目视图，不存在返回 `404`。
- `GET /api/projects/:projectId/rules` 返回项目常驻规则与动态记录视图。
- `GET /api/projects/:projectId/triage-issues` 返回项目待分诊 GitHub Issue 视图。

### 2.4 `GET /api/business-tasks/:businessTaskId` 与 `/history`

- `GET /api/business-tasks/:businessTaskId` 返回单个业务任务的完整详情（`businessTask`、`coordinator`、`workers`、`decisions`、`milestones`、`directChats`、`deliveryAudit`、`timeline`、`cursor` 及可选 `pageInfo`）。可选 `?limit=<正整数>`（或请求头 `X-Dashboard-Limit`）启用分页。
- `GET /api/business-tasks/:businessTaskId/history?before=<nextCursor>&limit=<n>` 反向游标分页拉取更早历史。

### 2.5 `GET /api/tasks/:taskId` 与 `/history`

- `GET /api/tasks/:taskId` 返回单个 Actor 的详情。可选 `?limit=<正整数>`（或 `X-Dashboard-Limit`）与 `?compact=1`（或 `X-Dashboard-Compact: 1`）。
- `GET /api/tasks/:taskId/history?before=<nextCursor>&limit=<n>` 反向游标分页拉取单个 Actor 更早的消息与时间线。

### 2.6 `GET /api/events` 按需实时执行事件流（SSE）

仅建议在进入排障视图时建立连接，退出视图后立即断开。

- 查询参数中 `taskId` 与 `businessTaskId` 二选一，可选 `threadId` 与 `after=<epoch:seq>`（或请求头 `Last-Event-ID`）。
- 事件包含 `execution`、`reset` 与 `stream-error`，每 10 秒发送 `: heartbeat` 保活。收到 `reset` 后应先重新拉取详情接口取得最新 `cursor` 再重连。

## 3. 写接口（POST 命令）

所有写接口均要求 `Content-Type: application/json`，请求体为不超过 `256 KiB` 的 JSON 对象（超限返回 `413`），并支持通过请求头 `Idempotency-Key` 或请求体 `idempotencyKey`（生命周期接口为 `requestId`）传入幂等键。并发冲突返回 `409 Conflict` 并尽量附带最新实体供前端原地收敛。

| 方法与路径 | 用途 | 核心请求体字段 |
| --- | --- | --- |
| `POST /api/tasks/:taskId/approvals` | 批准或拒绝原生工具审批 | `requestId`, `threadId`, `turnId`, `epoch`, `decision` (`"approve" \| "reject"`), 可选 `idempotencyKey` |
| `POST /api/tasks/:taskId/control` | 对 Actor 执行人工运维控制 | `action` (`"release_uncertain" \| "resume" \| "pause" \| "interrupt"`), 可选 `reason`, 可选 `idempotencyKey` |
| `POST /api/tasks/:taskId/messages` | 向指定 Worker 发送直连追问 | `text`, 可选 `mirrorToFeishu` (默认 `false`), 可选 `interruptCurrentTurn` (默认 `false`), 可选 `idempotencyKey` |
| `POST /api/tasks/:taskId/reasoning-effort` | 调整指定 Actor 推理强度 | `reasoningEffort`, 可选 `idempotencyKey` |
| `POST /api/business-tasks/:businessTaskId/lifecycle` | 关单结案或重新激活业务任务（乐观锁） | `expectedVersion`, `lifecycle` (`{ kind: "close", outcome, summary, ... }` 或 `{ kind: "reopen", summary, ... }`), 可选 `mirrorToFeishu` (默认 `true`), 可选 `requestId` |
| `POST /api/projects/:projectId/messages` | 向项目协调者下达新任务或工作台指令 | `text`, 可选 `businessTaskId`, 可选 `mirrorToFeishu` (默认 `true`), 可选 `interruptCurrentTurn` (默认 `false`), 可选 `idempotencyKey` |
| `POST /api/projects/:projectId/decisions/:decisionId/respond` | 对未决待决策拍板或关闭 | `outcome` (`"resolved" \| "dismissed"`), 可选 `selectedOptionId`, 可选 `note`, 可选 `mirrorToFeishu` (默认 `true`), 可选 `interruptCurrentTurn` (默认 `false`), 可选 `idempotencyKey` |
| `POST /api/projects/:projectId/rules` | 新增或更新项目规则记录 | `key`, `kind`, `scope`, `text`, 可选 `idempotencyKey` |
| `POST /api/projects/:projectId/rules/archive` | 归档指定项目规则记录 | `key`, `scope`, 可选 `reason`, 可选 `idempotencyKey` |

## 4. 错误码约定

- `400 Bad Request` 表示 JSON 解析失败、Schema 校验失败、非法游标或路径参数。
- `403 Forbidden` 表示 Host 不在白名单、Origin 未被允许或跨站请求拦截。
- `404 Not Found` 表示路由不存在（含已移除的旧前端页面路径）或目标项目、任务、业务任务不存在。
- `405 Method Not Allowed` 表示只读模式下尝试写入，或使用了不支持的 HTTP 方法。
- `409 Conflict` 表示乐观锁版本冲突、审批或待决策已被处理、幂等键冲突或栅栏失效。
- `413 Payload Too Large` 表示请求体超过 `256 KiB`。
- `415 Unsupported Media Type` 表示写接口未使用 `application/json`。
- `503 Service Unavailable` 表示控制平面正在停机。
