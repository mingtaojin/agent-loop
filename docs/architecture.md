# Durable Agent Control Plane 架构

Agent Loop 采用控制平面与数据平面严格分离的分层架构，并在控制平面内实行严格的 Orchestrator-Workers 星型拓扑与 CQRS 单一写入源边界。设计决策记录见 [ADR 0028](adr/0028-actor-control-plane-and-relational-storage.md) 与 [ADR 0029](adr/0029-async-decision-control-plane.md)。

## 分层边界与无环依赖

```text
CLI (src/cli.ts)
 ├── Control Plane (src/control/*)
 │    ├── Storage Layer (src/storage/*)         [28 张 STRICT 表 SQLite v6]
 │    ├── Data Plane ACL (src/adapters/*)       [ExecutionRouter / Codex / AGY / Feishu / GitHub]
 │    └── Core Domain (src/domain.ts, tools.ts, ports.ts, execution.ts, config.ts, security.ts)
 ├── Ingress (src/ingress/*)                    [GitHubIngress / FeishuIngress]
 └── Dashboard & Command Channel (src/dashboard/*)
      [只依赖 Storage 只读视图、Core Domain、CommandPort 与 ClientAuthGuard]
```

边界约束：

- `src/adapters/*` 仅依赖核心领域类型与端口契约，不引用 `src/storage/*`、`src/control/*`、`src/ingress/*` 或 `src/dashboard/*`。
- `src/storage/*` 仅依赖核心领域类型与安全脱敏工具，不引用控制逻辑或平台适配器。
- `src/dashboard/*` 禁止静态或动态 import `src/control/*` 或 `src/ingress/*`；所有读查询走只读 `ControlPlaneStore` 与 `LiveExecution`，所有写命令通过构造注入的 `CommandPort` 与 `ClientAuthGuard` 边界提交给 `ControlPlaneRuntime` 单一写入源。
- 全部源文件构成无环有向依赖图（DAG）。

## 模块职责

| 层级 | 模块 | 职责 |
| --- | --- | --- |
| 核心领域 | `domain.ts`、`tools.ts`、`execution.ts`、`ports.ts`、`config.ts`、`security.ts` | 业务任务、决策中断与信任档位模型、三工具角色 Schema、`CommandPort` 与 `DecisionChannelAdapter` 端口契约、配置校验与热更新 |
| 存储层 | `storage/database.ts` | SQLite v6 28 张 STRICT 表初始化、排他锁、v4/v5 到 v6 原子就地升级、savepoint 事务、心跳与诊断聚合、`SchemaVersionMismatchError` fail-fast 守卫 |
| 存储层 | `storage/actor-repo.ts` | Actor 生命周期、待决原生请求同步、任务结束账本、线程归档、执行迁移记录、群退场与回补游标、执行事件 |
| 存储层 | `storage/mailbox-repo.ts` | 顺序持久信箱（含 `decision_resolution` 结构化出处）、附件落盘记录、定时提醒触发与不确定障碍释放 |
| 存储层 | `storage/outbox-repo.ts` | 事务型发件箱、原生中断卡片、审批动作队列与 Worker 回合终结单调索引 |
| 存储层 | `storage/project-repo.ts` | 项目元数据、GitHub Issue/评论与修订账本、业务任务及信任档位（`trust_level` / `trust_source` / `trust_updated_at`）、项目记录、幂等动作回执 |
| 存储层 | `storage/decision-repo.ts` | 渠道无关业务决策中断（`decision_interrupts`）与多通道投递闭单账本（`decision_deliveries`） |
| 存储层 | `storage/status-surface-repo.ts` | 项目协调群 0-token 置顶状态卡状态（`project_status_surfaces`） |
| 控制平面 | `control/lanes.ts` | 按 Actor ID 或决策 ID 串行化的车道队列与运行生命周期接口 |
| 控制平面 | `control/prompt-assembler.ts` | 按角色装配系统提示词、校验线程后端与配置一致性、无状态群标题摘要 |
| 控制平面 | `control/group-manager.ts` | 项目协调群与按需任务群创建、可用性核验、群退场与代际递增 |
| 控制平面 | `control/outbox-dispatcher.ts` | 群代际栅栏过滤、审批卡片退避重试、Worker 文本与结束提示顺序投递 |
| 控制平面 | `control/decision-manager.ts` | `requestDecision` / `cancelDecision` / `resolveDecision` 乐观锁事务裁决、单任务信任档位更新、多通道扇出关闭与退避重对齐 |
| 控制平面 | `control/feishu-decision-channel.ts` | `DecisionChannelAdapter` 飞书实现，经 CardKit 2.0 推送紧凑决策卡并在闭环后自动更新置灰删按钮 |
| 控制平面 | `control/status-surface-reconciler.ts`、`control/status-surface-model.ts` | 项目协调群 0-token 置顶状态卡渲染、紧急程度分级（含开放决策计数）、节流与轮换恢复 |
| 控制平面 | `control/interrupt-manager.ts` | 原生审批按需开群、中断卡片入队、多端回调鉴权与栅栏校验（`approve` + `approveFromCommand`）、重启后 `processing -> uncertain` 收敛 |
| 控制平面 | `control/mailbox-driver.ts` | 线程创建幂等保护、Codex 回合内 `steer` 及竞态回退、AGY 排队待 `turn_end` 续跑、附件下载与显式重试 |
| 控制平面 | `control/project-commands.ts` | 最小三工具面硬校验、协调者 `request_decision` / `cancel_decision` / 1000 字群发护栏、未决决策归档守卫、星型拓扑路由与幂等回执 |
| 控制平面 | `control/execution-migrator.ts` | 协调者与 Worker 显式跨底座迁移、旧线程归档、代际递增与幂等回执 |
| 控制平面 | `control/reconciler.ts` | 周期对账循环、有限故障恢复、定时提醒唤醒、操作员 `pause` / `resume` / `status` / `release_uncertain` 控制 |
| 控制平面 | `control/runtime.ts` | 组合所有控制平面模块、`CommandPort` 实现体、入口、状态卡调度与实时控制事件流 |
| 入口层 | `ingress/github-ingress.ts` | 按项目配置仓库轮询 Issue 与评论，记录过滤原因，仅将变化事件送入协调者信箱 |
| 入口层 | `ingress/feishu-ingress.ts` | 飞书长连接消息路由、原生审批与决策卡片回调分发、断线重连后的有效群历史回补 |
| 数据平面 | `adapters/execution-router.ts`、`adapters/codex*.ts`、`adapters/agy*.ts`、`adapters/feishu*.ts`、`adapters/github.ts` | 异构代理防腐层、按角色注入三工具面、飞书 CardKit 2.0 卡片与 AES-GCM 防伪回调签名、GitHub 客户端 |
| 看板与命令通道 | `dashboard/server.ts`、`dashboard/auth-guard.ts`、`dashboard/artifacts.ts`、`dashboard/intake-rules.ts`、`dashboard/live-execution.ts`、`dashboard/reader.ts`、`dashboard/presentation.ts`、`dashboard/view-model.ts`、`dashboard/page.ts`、`dashboard/ui-*.ts` | 单端口本机决策收件箱、局域网只读 HTTP/SSE、可插拔 `ClientAuthGuard` / `LoopbackCsrfGuard` 鉴权、托管产物只读预览与接单规则控制 |

## 最小工具面、互动分级与信任档位

框架仅向底层代理暴露 3 个顶层工具，并在控制平面按调用方角色、活跃 Turn 与连接纪元强制校验：

1. `project_action`：
	- Worker 允许 `status`、`open_group`、`record`、`schedule_reminder`、`cancel_reminder`。
	- 项目协调者额外允许 `dispatch`、`request_decision`、`cancel_decision`、`set_business_task_lifecycle`、`complete_task`。
	- `request_decision` 在同一业务任务已有 `open` 决策时默认拒绝，仅当显式传入 `replaceExisting: true` 时在单事务内将旧待办置为 `superseded`（关联 `superseded_by_id`）并扇出关闭旧卡片。
	- `set_business_task_lifecycle` 将任务归档为 `historical` 时，若仍存在 `open` 决策中断则直接拒绝。
2. `send_agent_message`：项目协调者可向本项目任意 Worker 发消息；Worker 仅允许向本项目协调者发消息，正文上限 1500 字符，详尽报告与日志写入托管产物文件并通过路径传递。
3. `send_group_message`：显式向当前绑定群发送消息，受 `target_group_generation` 栅栏保护；项目协调者的 `send_group_message` 施加 **1000 字符**硬上限（`coordinatorGroupMessageMaxChars`），超长拒绝并引导写入产物文件后调用 `request_decision`。

控制平面在派单创建业务任务时按项目 `trust` 策略（默认 `bug -> auto`、`feature -> supervised`、`manualDefault -> supervised`、`fallback -> supervised`）初始化持久化 `trust_level`，并支持通过命令通道针对单条业务任务实时升降档（`auto` / `supervised` / `manual`）。`trust_level` 只控制业务推进门禁，不放宽底层执行器工具或沙箱权限。

## CQRS 命令通道与鉴权边界

`dashboard/server.ts` 单端口默认监听 `0.0.0.0:8787`，保持局域网免登录只读，并将写入口统一收口至 `ClientAuthGuard` 与 `CommandPort`：

- **只读接口（允许局域网只读访问）**：`GET /`、`GET /api/snapshot`、`GET /api/v1/inbox`、`GET /api/v1/decisions/:id`、`GET /api/projects`、`GET /api/projects/:id`、`GET /api/tasks/:id`、`GET /api/artifacts`、`GET /api/intake-rules`、`GET /api/events`（SSE，新增 `event: control` 推送 `decision_updated` 与 `trust_updated`）。
- **受控写接口（强制通过 `ClientAuthGuard`）**：
	- `POST /api/v1/decisions/:id/resolve` -> `CommandPort.resolveDecision`
	- `POST /api/v1/approvals/:id/resolve` -> `CommandPort.resolveNativeApproval`
	- `PATCH /api/v1/business-tasks/:id/trust` -> `CommandPort.updateBusinessTaskTrust`
	- `PUT /api/intake-rules` 与 `POST /api/intake-rules/preview`
- **默认 `LoopbackCsrfGuard`**：校验 `isLoopbackRemoteAddress` 与 `isLoopbackHostHeader`，要求 `Sec-Fetch-Site` 为 `same-origin` 或 `none`，并通过 `timingSafeEqual` 比对进程启动生成的 32 字节随机 `X-AgentLoop-Token`（仅对本机回环 HTML 注入 meta 标签，绝不向非回环请求泄露）。远端请求或缺失凭据写请求一律返回 `403`。

## 28 张 STRICT 表 SQLite v6 存储

数据库版本号为 `PRAGMA user_version = 6`，全程开启 `WAL` 与 `foreign_keys = ON`：

- **运行时与诊断（2 张）**：`runtime_state`、`diagnostic_rollups`
- **项目、GitHub 与业务台账（8 张）**：`projects`、`project_issues`、`project_comments`、`github_revisions`、`business_tasks`（含 `trust_level` / `trust_source` / `trust_updated_at`）、`business_task_events`、`project_records`、`action_receipts`
- **Actor 状态与生命周期（8 张）**：`actors`、`actor_pending_requests`、`actor_completions`、`actor_thread_history`、`retired_groups`、`group_backfill_state`、`durable_operations`、`execution_migrations`
- **信箱、发件箱与原生审批（6 张）**：`actor_mailbox`（含 `decision_resolution` 出处约束）、`mailbox_attachments`、`actor_reminders`、`interrupt_cards`、`actor_outbox`、`approval_actions`
- **异步决策与状态卡（3 张）**：`project_status_surfaces`、`decision_interrupts`、`decision_deliveries`
- **执行轨迹（1 张）**：`execution_events`

核心约束与迁移行为：

- `idx_decision_interrupts_one_open_per_task` 保证同一 `business_task_id` 同一时刻最多 1 条 `status = 'open'` 的决策中断；`UNIQUE(project_id, coordinator_id, request_id)` 保证幂等重放。
- `decision_deliveries` 以 `(decision_id, channel, target_key)` 跟踪多端外推投影状态（`pending` / `sent` / `closing` / `closed` / `failed`）与退避重试。
- `idx_actors_one_coordinator_per_project` 保证每项目最多 1 个协调者；`interrupt_cards` 与 `idx_actor_outbox_worker_ended_unique` 保留原有用作废与顺序栅栏。
- 启动可写连接打开旧版 v4（25 表）或 v5（26 表）数据库时，`ControlPlaneDatabase` 在单一事务内执行 `migrateToV6` 自动原子升级并做外键核验；遇到低于 v4、高于 v6、缺表或残留未登记表时立即抛出 `SchemaVersionMismatchError` 并释放 `owner.sqlite` 独占锁。只读连接面对空目录安全降级为空视图。

## 投递、审批、双端卡片与恢复语义

- **双端决策闭环与扇出**：任意受控入口（本机 `8787` 决策收件箱、飞书 CardKit 2.0 紧凑卡片或后续移动客户端）提交裁决后，`DecisionManager.resolveDecision` 在单事务内检查 `id`、`expectedVersion` 与 `status = 'open'`，落盘裁决、向协调者信箱写入结构化 `decision_resolution` 并自动唤醒协调者，同时将所有活跃通道投影标为 `closing`；事务外异步扇出关闭其余通道（如调用 `FeishuAdapter.closeDecisionCard` 原地 `patch` 正文并 `delete('card_actions')` 删按钮），推送 SSE `decision_updated` 并触发置顶状态卡紧急刷新。
- **飞书防伪签名与意见晋升**：飞书紧凑卡片按钮载荷使用 AES-256-GCM 签名密钥派生标签 `agent_loop_decision` 绑定 `decisionId`、`expectedVersion`、`action`、`optionId`、`chatId` 与 `senderId`；提交时若存在 `form_value.decision_note`，`review` 的 `approve` 自动晋升为 `approve_with_edits`。过期或已处理卡片回调返回 `warning` / `info` toast 而不重复唤醒协调者。
- **原生审批多端解除硬编码**：`InterruptManager.approveFromCommand` 与 `InterruptManager.approve` 共用 `approval_actions` 队列与 `connectionEpoch` 栅栏，支持从本机决策收件箱或飞书任务群卡片批准/拒绝高风险工具权限，并在确认后关闭远端飞书审批卡；重启时滞留在 `processing` 的动作转为 `uncertain` 而不重复批准。
- **重启补偿与异构投递**：服务重启后 `ControlPlaneRuntime.recover()` 自动执行 `reconciler.recover()`、`feishuIngress.backfill()`、`decisions.reconcileDeliveries()`（补发 `pending` 卡片、幂等补关残留 `closing` 卡片）与 `statusSurface.reconcileAll()`。Codex 回合内 `steer` 竞态回退与 AGY `turn_end` 排队续跑语义保持不变。
