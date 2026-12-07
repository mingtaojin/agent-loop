---
status: accepted
---

# 按角色裁剪并提供最小 Codex 工具集

2026-12-06，我们将 Agent Loop 向底层 Codex 会话暴露的动态工具按协调者与执行者角色拆分，并移除历史迁移、操作员控制和细粒度台账动作。

所有协调项目成员在所属项目目录及默认分配的任务专属产物目录下工作，不再向 Codex 提供 `ensure_workspace`、`workspace-client` 和 `release_workspace`。Runtime 继续恢复既有持久化资源并对账历史工作树清理，清理后继续工作的任务由 Runtime 自动补建默认专属产物目录，不再暴露 `allocate_artifacts` 与 `register_artifact`。

业务任务建档并入 `dispatch` 的可选 `source` 参数，派单时在同一事务内幂等创建或复用业务任务并关联 Worker；后续阶段可复用相同 `source` 或返回的 `businessTaskId`。移除独立的 `create_business_task` 与 `assign_business_task`（调整 ADR 0026 的分步工具入口，保留 `BusinessTaskLedger` 与显式生命周期契约）。待触发提醒随每轮上下文直接提供，移除 `list_reminders`。同时从 Codex 工具层移除 `plan_group_cleanup`、`confirm_group_cleanup`、`apply_group_cleanup`、`claim_intake`（及 `unassigned_intakes` 状态分区）、`control` 和 `rotate`。

保留稳定的三个顶层工具名 `project_action`、`send_agent_message` 和 `send_group_message`，使既有保留的 Codex Thread 与 `project-client` 回退通道无需迁移名称，但新建会话按角色注册不同的 `project_action` Schema，且 Runtime 在调用边界按调用方角色严格校验：Worker 仅暴露 `status`、`open_group`、`record`、`schedule_reminder` 和 `cancel_reminder` 五个动作；协调者暴露上述动作及 `dispatch`、`set_business_task_lifecycle`、`complete_task` 和 `cleanup_artifacts`。
