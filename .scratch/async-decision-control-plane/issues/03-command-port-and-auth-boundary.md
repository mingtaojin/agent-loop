Status: ready-for-agent

# 03 统一 CommandPort、版本化 API 与可插拔 ClientAuthGuard

参考规格：[../spec.md](../spec.md) 第 5 节  
前置依赖：`02-decision-manager-and-tools.md`

## 目标

为 `src/dashboard/server.ts` 建立面向多客户端（本机网页 + 未来手机 App）的版本化只读与命令接口、可插拔鉴权守卫，并将既有的接单规则读写统一收口到同一边界，继续保持 `src/dashboard/*` 不依赖 `src/control/*`。

## 涉及模块

- `src/dashboard/auth-guard.ts`（新增）：定义 `ClientAuthGuard` 接口与首期 `LoopbackCsrfGuard`（校验回环来源 IP、回环 Host、`Sec-Fetch-Site` 同源头及进程内存随机 32 字节 CSRF Token），预留未来 `PairedDeviceTokenGuard` 挂载位。
- `src/dashboard/server.ts`：
  - 保持默认 `0.0.0.0:8787` 单端口；仅在对本机回环请求渲染页面时向前端注入内存 CSRF Token，非回环请求绝不下发令牌。
  - 新增版本化只读端点 `GET /api/v1/inbox`、`GET /api/v1/decisions/:id`，扩展 SSE `/api/events` 推送决策与信任档位变更。
  - 新增受 `ClientAuthGuard` 保护的写端点：`POST /api/v1/decisions/:id/resolve`、`POST /api/v1/approvals/:id/resolve`、`PATCH /api/v1/business-tasks/:id/trust`。
  - 将既有 `PUT /api/intake-rules` 与 `POST /api/intake-rules/preview` 统一迁入 `ClientAuthGuard` 与 `CommandPort`，修补预览接口缺回环校验的问题。
- `src/dashboard/reader.ts`、`src/dashboard/view-model.ts`、`src/cli.ts`：在只读投影中接入决策中断与业务任务信任档位；在 `cli.ts` 将 `ControlPlaneRuntime` 的 `CommandPort` 实现注入 `startDashboard`。

## 验收标准

- 新增与更新 `test/dashboard-command-channel.test.ts` 及 `test/dashboard.test.ts` 覆盖：
  1. 非回环远程 IP 调用所有写接口（含 `POST /api/intake-rules/preview`）一律返回 `403`，且页面响应不包含 CSRF Token；
  2. 回环请求缺少或伪造 `X-AgentLoop-Token` / 非同源 `Sec-Fetch-Site` 时一律返回 `403`；
  3. 合法本机回环请求可完成决策拍板、原生审批、信任档位修改，并准确透传 `409`（过期版本 / 已处理）；
  4. 静态导入检查确认 `src/dashboard/*` 零导入 `src/control/*` 与 `src/ingress/*`。
- `npm run check && npm run build && npm test` 全绿。

## Comments

- 2026-12-15：已完成实现与验证（`ClientAuthGuard` / `LoopbackCsrfGuard`、版本化 `/api/v1/*` 读写端点、全局 SSE `control` 事件、统一收口 `PUT /api/intake-rules` 与 `POST /api/intake-rules/preview` 门禁、`ProjectDashboardReader` 决策与信任投影及无环导入 AST 守卫）；`npm run check && npm run build` 与 26 项定向测试全绿。
