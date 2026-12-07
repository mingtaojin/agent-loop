Status: ready-for-agent

# 精简并提供按角色隔离的 Codex 动态工具

## 目标与完成判据

删除提供给底层 Codex 会话的历史遗留、过度细粒度台账及操作员级运维工具，将业务任务建档并入派单动作，并按协调者（Coordinator）与执行者（Worker）角色隔离下发动态工具 Schema：

1. 移除顶层工具 `ensure_workspace` 及其命令行回退 `workspace-client`，协调项目成员统一在所属项目目录及默认专属产物目录下工作，保留已有持久化资源的恢复与清理对账。
2. 从 `project_action` 移除 12 个冗余或被吸收的子动作：
   - 历史群批量清理：`plan_group_cleanup`、`confirm_group_cleanup`、`apply_group_cleanup`
   - 历史未归属认领：`claim_intake`（及 `status` 的 `unassigned_intakes` 分区）
   - 细粒度资源与产物记账：`release_workspace`、`allocate_artifacts`、`register_artifact`（任务初始化与清理后重开自动保障默认专属产物目录；`cleanup_artifacts` 的 `scopeIds` 改为可选，省略时默认清理目标任务当前未封存专属资源）
   - 操作员控制与手工会话轮换：`control`、`rotate`
   - 独立提醒列表查询：`list_reminders`（待触发提醒直接随每轮任务上下文提供）
   - 独立业务任务建档与旧任务补绑：`create_business_task`、`assign_business_task`（在 `dispatch` 中支持可选 `source` 选择器原子完成幂等建档与关联，亦兼容直接传已有 `businessTaskId`）
3. 按角色隔离 Codex 动态工具定义与运行时边界校验：
   - Worker 会话仅注册 `send_agent_message`、`send_group_message` 与仅含 5 个动作（`status`、`open_group`、`record`、`schedule_reminder`、`cancel_reminder`）的 Worker 版 `project_action`；其中 `open_group.taskId` 可选（默认自身），`record` 仅写入自身任务范围。
   - Coordinator 会话注册 `send_agent_message`、`send_group_message` 与含 9 个动作（`status`、`dispatch`、`set_business_task_lifecycle`、`complete_task`、`cleanup_artifacts`、`open_group`、`record`、`schedule_reminder`、`cancel_reminder`）的 Coordinator 版 `project_action`。
4. 全量类型检查、构建、单元测试及角色工具 Schema 体积与边界拒绝验证通过。
