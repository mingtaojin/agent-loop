# Durable Agent Control Plane 架构

Agent Loop 采用控制平面与数据平面严格分离的极简分层架构，并在控制平面内实行严格的 Orchestrator-Workers 星型拓扑。设计决策记录见 [ADR 0028](adr/0028-actor-control-plane-and-relational-storage.md)。

## 分层边界与无环依赖

```text
CLI (src/cli.ts)
 ├── Control Plane (src/control/*)
 │    ├── Storage Layer (src/storage/*)         [25 张 STRICT 表 SQLite v4]
 │    ├── Data Plane ACL (src/adapters/*)       [ExecutionRouter / Codex / AGY / Feishu / GitHub]
 │    └── Core Domain (src/domain.ts, tools.ts, ports.ts, execution.ts, config.ts)
 ├── Ingress (src/ingress/*)                    [GitHubIngress / FeishuIngress]
 └── Control-Plane HTTP/SSE API (src/dashboard/*) [无界面 API 聚合与命令边界，不内嵌前端资源]
```

边界约束：

- `src/adapters/*` 仅依赖核心领域类型与端口契约，不引用 `src/storage/*`、`src/control/*`、`src/ingress/*` 或 `src/dashboard/*`。
- `src/storage/*` 仅依赖核心领域类型，不引用控制逻辑或平台适配器。
- `src/dashboard/*` 仅提供无界面 HTTP/SSE 控制平面 API（读模型聚合、有界实时事件流与受控命令入口），不内嵌前端静态资源；详见 [ADR 0032](adr/0032-headless-api-and-detached-workbenches.md) 与 [控制平面 API 契约](api/control-plane-api.md)。
- 全部源文件构成无环有向依赖图（DAG）。

## 模块职责

| 层级 | 模块 | 职责 |
| --- | --- | --- |
| 核心领域 | `domain.ts`、`tools.ts`、`execution.ts`、`ports.ts`、`config.ts` | 核心任务/项目/信箱/发件箱/中断卡片领域模型、三工具 Schema、后端能力表、外部端口接口与配置校验 |
| 存储层 | `storage/database.ts` | SQLite v5 25 张 STRICT 表初始化（含 v4 到 v5 原子升级与必需列校验）、排他锁、savepoint 事务、心跳与诊断聚合、`SchemaVersionMismatchError` fail-fast 守卫 |
| 存储层 | `storage/actor-repo.ts` | Actor 生命周期、待决原生请求全量同步、任务结束账本、线程归档、执行迁移记录、群退场与回补游标、执行事件 |
| 存储层 | `storage/mailbox-repo.ts` | 顺序持久信箱、附件落盘单源记录、定时提醒触发与不确定障碍释放 |
| 存储层 | `storage/outbox-repo.ts` | 事务型发件箱、人工中断卡片、审批动作队列与 Worker 回合终结单调索引 |
| 存储层 | `storage/project-repo.ts` | 项目元数据、GitHub Issue/评论与统一版本账本、业务任务及事件、项目记录、幂等动作回执 |
| 控制平面 | `control/lanes.ts` | 按 Actor ID 串行化的车道队列与运行生命周期接口 |
| 控制平面 | `control/prompt-assembler.ts` | 按角色装配系统提示词、按角色获取底座引导、校验线程后端与配置一致性 |
| 控制平面 | `control/group-manager.ts` | 项目协调群创建、可用性核验、群退场与代际递增（仅限项目协调者） |
| 控制平面 | `control/outbox-dispatcher.ts` | 协调群代际栅栏过滤、协调者审批卡片 30 秒退避重试、对非协调者（含遗留 Worker）静默丢弃或收敛避免空转 |
| 控制平面 | `control/interrupt-manager.ts` | 协调者原生审批飞书发卡、Worker 原生审批登记工作台卡片并向项目协调群发送简洁文字提醒、回调鉴权与栅栏校验、重启后 `processing -> uncertain` 收敛 |
| 控制平面 | `control/mailbox-driver.ts` | 线程创建幂等保护、Codex 回合内 `steer` 及竞态回退、AGY 排队待 `turn_end` 续跑、按角色路由原生问题回复、附件下载与显式重试 |
| 控制平面 | `control/project-commands.ts` | 按角色裁剪工具面硬校验、星型拓扑消息路由、双桶记录热上下文注入（常驻规则桶 + 活跃动态桶）、轮转首轮结构化换班快照、事务性派单与业务任务建档、结构化待决策管理、幂等回执 |
| 控制平面 | `control/execution-migrator.ts` | 协调者与 Worker 显式跨底座迁移、旧线程归档、代际递增与幂等回执 |
| 控制平面 | `control/reconciler.ts` | 周期对账循环、有限故障恢复、定时提醒唤醒、操作员 `pause` / `resume` / `status` / `release_uncertain` 控制 |
| 控制平面 | `control/runtime.ts` | 组合所有控制平面模块、入口与只读实时事件流，管理启停与定时器 |
| 入口层 | `ingress/github-ingress.ts` | 按项目配置仓库轮询 Issue 与评论，记录过滤原因，仅将变化事件送入协调者信箱 |
| 入口层 | `ingress/feishu-ingress.ts` | 飞书长连接消息路由（仅接受项目协调群）、审批卡片回调分发、断线重连后的项目协调群历史回补 |
| 数据平面 | `adapters/execution-router.ts`、`adapters/codex.ts`、`adapters/codex-events.ts`、`adapters/agy.ts`、`adapters/agy-mcp.ts`、`adapters/ssh.ts` | 异构代理防腐层：按 `(backend, node)` 路由本机 Codex/AGY 与远端 SSH AGY 会话、按角色注入工具面（协调者 3 工具、Worker 2 工具）与角色引导、能力探测、本地回环及远端独立局域网鉴权桥与原子远端文件暂存 |
| 控制面 API | `dashboard/live-execution.ts`、`dashboard/reader.ts`、`dashboard/view-model.ts`、`dashboard/commands.ts`、`dashboard/server.ts` | 纯无界面 HTTP/SSE 控制平面接口（`/api/meta`、快照、详情、规则、SSE、受控命令与热更新 CORS 白名单） |

## 按角色裁剪的工具面与星型拓扑

框架按调用方角色向底层代理暴露最小工具面，并在适配层与控制平面按调用方角色、活跃 Turn 与连接纪元强制校验（详见 [ADR 0030](adr/0030-retire-worker-task-groups.md)）：

- **项目协调者（3 个工具）**：
  1. `project_action`：支持 `status`、`dispatch`、`set_business_task_lifecycle`、`complete_task`、`request_decision`、`resolve_decision`、`record`、`schedule_reminder`、`cancel_reminder` 共 9 个动作（已移除 `open_group`）。
  2. `send_agent_message`：向本项目任意 Worker 发消息。
  3. `send_group_message`：显式向当前绑定的项目协调群发送消息，受 `target_group_generation` 栅栏保护。
- **执行者 Worker（2 个工具）**：
  1. `project_action`：仅允许 `status`、`record`、`schedule_reminder`、`cancel_reminder` 共 4 个动作。
  2. `send_agent_message`：仅允许向本项目协调者发消息，禁止 Worker 之间直连。
  - Worker 不暴露也不允许调用 `send_group_message`，且不再拥有独立的飞书任务群。

所有写操作都要求调用方提供 `requestId`，并在 `action_receipts` 中校验请求指纹：相同参数重放返回已提交回执，不同参数复用同一 `requestId` 直接拒绝。

## 25 张 STRICT 表 SQLite v5 存储

数据库版本号固定为 `PRAGMA user_version = 5`，全程开启 `WAL` 与 `foreign_keys = ON`。在读写模式下打开完整 v4 库时，控制平面通过原子事务重建表自动升级至 v5（回填历史记录节点为 `local` 并校验外键完整性）；对于 v3 及更早版本、缺表、缺列、存在未登记残留表（如 `meta`）或只读模式打开未升级 v4 库，立即抛出 `SchemaVersionMismatchError` 并释放 `owner.sqlite` 独占锁：

- **运行时与诊断（2 张）**：`runtime_state`、`diagnostic_rollups`
- **项目、GitHub 与业务台账（8 张）**：`projects`、`project_issues`、`project_comments`、`github_revisions`、`business_tasks`、`business_task_events`、`project_records`、`action_receipts`
- **Actor 状态与生命周期（8 张）**：`actors`、`actor_pending_requests`、`actor_completions`、`actor_thread_history`、`retired_groups`、`group_backfill_state`、`durable_operations`、`execution_migrations`
- **信箱、发件箱与人工中断（6 张）**：`actor_mailbox`、`mailbox_attachments`、`actor_reminders`、`interrupt_cards`、`actor_outbox`、`approval_actions`
- **执行轨迹（1 张）**：`execution_events`

数据库层通过约束直接封堵非法状态：

- `idx_actors_one_coordinator_per_project` 保证每个项目最多存在 1 个协调者。
- `actors` 的 `CHECK` 约束禁止协调者写入 Worker 执行配置列（含 `execution_node`），并强制 `thread_id`、`thread_backend` 与 `thread_node` 三元成对出现。
- `interrupt_cards` 的 `UNIQUE(actor_id, connection_epoch, request_id, group_generation)` 既防止同群代际重复发卡，又允许任务群解散重建后在同一原生请求上签发新代际卡片。
- `idx_actor_outbox_worker_ended_unique` 保证同一 Worker 回合仅记录一次终结标记，且须等待该回合全部 `worker_body` 发送确认后才外发「本轮已结束」。

启动或打开数据目录时，若检测到不支持的版本、缺表、缺列或存在未登记的残留表（如 `meta`），立即抛出 `SchemaVersionMismatchError` 并释放 `owner.sqlite` 独占锁。只读模式面对尚不存在数据库文件的空目录时安全降级为空视图。

## 投递、审批与恢复语义

- **异构投递**：Codex 活跃回合内使用 `steer`（遇到回合已结束竞态时重查 `inspect` 并回退 `startTurn`）；AGY 声明 `supportsMidTurnSteer = false`，活跃回合内新输入保持 `pending`，待 `turn_end` 事件到达后自动拉起下一回合。
- **不确定障碍与离线运维控制**：输入投递响应丢失后置为 `uncertain` 并阻断后续输入，下次对账若在远端 `seenInputIds` 找到该投递 ID 则自动收敛为 `delivered`；若远端无法确认，操作员可在停服释放数据目录锁后执行 `npm start -- release-uncertain --config config.json --task-id <id> [--reason <text>]`（或在嵌入式运行时调用 `control(actorId, 'release_uncertain')`），将阻塞项记为 `dropped`、恢复暂存的 `held` 输入并继续投递队列。CLI 同时提供停服后的 `pause`、`resume` 与 `retry-attachment` 运维指令。
- **人工中断卡片与工作台审批**：
  - 项目协调者触发原生审批或权限请求时，继续在项目协调群发送绑定具体请求的飞书中断审批卡片。
  - Worker 触发原生审批或权限请求时，不再创建或使用飞书任务群：控制平面以 `chat_id = 'dashboard'` 直接写入工作台审批卡片记录（不入 Worker 发件箱），并向所属项目协调群发送一条幂等的简洁文字提醒（含业务任务名/Worker ID、审批类型、单行摘要与前往 Agent Loop 工作台处理的引导，不含任务群链接）。工作台卡片仅接受工作台通道处理，拒绝飞书回调。
  - 飞书卡片回调仅回执已接收决定而不提前关闭卡片；回调入队阶段按当前 Actor 范围校验授权用户、群/线程/回合/连接纪元绑定、过期时间与持久化待决请求快照；执行前由 `processApprovals` 结合执行器实时快照与连接纪元二次核验，并在确认、拒绝、不确定、过期或底层请求消失后关闭卡片（若卡片关联远端飞书 `cardId`，则同步更新关闭；工作台卡片安全跳过远端调用）；若重启时审批停留在 `processing`，直接转入 `uncertain` 而不重复批准。
- **跨底座迁移**：暂停态的协调者或 Worker 均可通过 `migrateExecution` 迁移到合法目标执行配置；旧线程归档入 `actor_thread_history`，`session_generation` 递增并写入迁移上下文输入，恢复后在目标底座新建线程续跑。
