---
status: accepted
---

# 纯粹 Actor 控制平面与 25 表关系型 SQLite v4 存储

2026-12-08，我们将 Agent Loop 收敛为极简持久代理控制平面（Durable Agent Control Plane），以严格的分层边界、星型 Actor 拓扑和 25 张 STRICT 表 SQLite v4 存储替换原先耦合的调度循环、历史兼容通道与键值 `meta` 表。

## 决策内容

1. **控制平面与数据平面分离。** 底层执行器（Codex 与 AGY）统一收口在 `src/adapters/` 防腐层后，由 `ExecutionRouter` 按线程归属和后端能力表分发调用。适配层只依赖共享领域类型、端口定义和工具 Schema，不依赖控制平面或存储层；编码、调试和内部子代理协作完全交给底层代理及其技能负责。
2. **纯粹 Actor 控制平面与星型拓扑。** 将原单文件调度循环拆分为职责单一的 `src/control/` 模块（`lanes`、`prompt-assembler`、`group-manager`、`outbox-dispatcher`、`interrupt-manager`、`mailbox-driver`、`project-commands`、`execution-migrator`、`reconciler`、`runtime`），并把 GitHub 与飞书入口独立到 `src/ingress/`，只读看板独立到 `src/dashboard/`。每个项目包含 1 个项目协调者和按需派发的 N 个 Worker，全部建模为带持久信箱、事务型发件箱、幂等键、栅栏令牌与对账循环的持久 Actor。Worker 之间禁止直连，一切跨任务协作经由项目协调者。
3. **最小三工具面与角色硬校验。** 框架仅向底层代理暴露 `project_action`、`send_agent_message` 和 `send_group_message`。移除 `cleanup_artifacts` 后，Worker 仅允许调用 `status`、`open_group`、`record`、`schedule_reminder`、`cancel_reminder`；项目协调者在此基础上增加 `dispatch`、`set_business_task_lifecycle` 和 `complete_task`。控制平面在每次调用边界按调用方角色、活跃 Turn 身份与连接纪元硬校验。
4. **移除过期历史兼容通道。** 删除 `workspace-bridge` 本地 IPC 回退、`workspace.ts` 工作树生命周期管理、`project-discovery` 与 `project-catalog` 目录发现、`task-closeout` 文件系统清理引擎、`feishu-progress` 进度卡片、旧 `intake` 认领与私聊/CLI 提单路径。保留轻量级持久化 `complete_task`、协调者与 Worker 的显式 `migrate-execution`、GitHub Issue 与评论直连协调者信箱、业务任务账本、定时自我唤醒与本地只读 HTTP/SSE 看板。
5. **25 张 STRICT 表 SQLite v4 存储与 Fail-Fast 策略。** 用 `src/storage/` 下的 5 个职责仓储（`database`、`actor-repo`、`mailbox-repo`、`outbox-repo`、`project-repo`）替换原 `store.ts` 与 `meta` 表。数据库启用 `STRICT`、`WAL` 和外键约束，通过局部唯一索引与 `CHECK` 约束在数据库层直接拒绝非法状态（例如同项目双协调者、协调者写入 Worker 执行列、孤立的线程后端、非法发件箱目标与同代际重复中断卡片）。数据库版本号固定为 `PRAGMA user_version = 4`，不再维护旧版自动迁移代码；检测到非 v4 版本、缺失必需表或存在 `meta` 等多余表时立即抛出 `SchemaVersionMismatchError` 并释放排他锁。
6. **显式不确定障碍释放。** 当消息投递因传输中断进入 `uncertain` 或 `delivering` 且远端 `inspect` 无法确认时，信箱保持阻塞以防重复执行；同时提供操作员离线命令 `release-uncertain`（停服释放目录锁后执行，与 `migrate-execution` 一致）与运行时控制动作 `control(actorId, 'release_uncertain')`，仅在确实释放阻塞条目时按审计原因记为 `dropped`、恢复暂存的 `held` 输入并复位故障态。

## 权衡与后果

- **拒绝自动迁移。** 保留旧版表结构与 `meta` 迁移脚本会长期拖累 Schema 演进并掩盖脏数据。改为在 v4 边界直接 fail-fast，升级前需要运维人员备份并重建空数据目录，同时从本地未跟踪配置文件中移除已废弃字段（顶层 `repositories`、`feishu.progress`、`engineering.promptPath`、`engineering.projectRoot`）。
- **无环分层依赖。** 全仓库保持无环模块依赖图。只读看板仅依赖领域层与只读存储视图，不触碰控制平面或入口层；适配器层不反向依赖存储或控制模块。
