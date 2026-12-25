---
status: accepted
---

# 按角色裁剪并提供最小 Codex 工具集

> **部分取代说明**：本 ADR 中关于向 Worker 暴露 `open_group` 与 `send_group_message`（以及协调者暴露 `open_group`）的约定已由 [ADR 0030](0030-retire-worker-task-groups.md) 取代；关于聚合顶层工具 `project_action`、旧三工具形态及向 Worker 暴露 `record` 的约定，现已由 [ADR 0032](0032-project-management-tools-and-state-model.md) 取代。工具集已按认知域拆分为协调者 8 个与执行者 3 个顶层工具；本 ADR 中关于移除细粒度工作树与产物管理工具、以及协调者空闲静默轮换的原则继续有效。

2026-12-06，我们将 Agent Loop 向底层 Codex 会话暴露的动态工具按协调者与执行者角色拆分，并移除历史迁移、操作员控制和细粒度台账动作。

所有协调项目成员在所属项目目录及默认分配的任务专属产物目录下工作，不再向 Codex 提供 `ensure_workspace`、`workspace-client` 和 `release_workspace`。Runtime 继续恢复既有持久化资源并对账历史工作树清理。清理后继续工作的任务由 Runtime 在启动或续接下一轮前自动补建默认专属产物目录，不再暴露 `allocate_artifacts` 与 `register_artifact`。`cleanup_artifacts` 的 `scopeIds` 改为可选，省略时默认清理目标任务当前未封存的可清理专属目录；新任务不再提供文件级 `undelivered` 登记入口，收尾安全由协调者在核实交付物已保存后再显式调用清理保证（既有持久化账本中已标记 `undelivered` 的历史目录仍受保护）。

业务任务建档并入 `dispatch` 的可选 `source` 参数，派单时在同一事务内幂等创建或复用业务任务并关联 Worker；后续阶段可复用相同 `source` 或返回的 `businessTaskId`。移除独立的 `create_business_task` 与 `assign_business_task`（调整 ADR 0026 的分步工具入口，保留 `BusinessTaskLedger` 与显式生命周期契约；没有业务关联记录的历史旧 Worker 保持未知，不再提供手工补绑工具）。待触发提醒随每轮上下文直接提供，移除 `list_reminders`。同时从 Codex 工具层移除 `plan_group_cleanup`、`confirm_group_cleanup`、`apply_group_cleanup`、`claim_intake`（及 `unassigned_intakes` 状态分区）、`control` 和 `rotate`。协调者会话改为在达到轮次上限且处于无待决请求与未投递输入的空闲状态时，由 Runtime 静默归档并解绑旧 Thread，不产生无事件唤醒，待下一条真实事件到达时自动建立新代次会话。

保留稳定的三个顶层工具名 `project_action`、`send_agent_message` 和 `send_group_message`。新建会话按角色注册不同的 `project_action` Schema，且 Runtime 在调用边界按调用方角色严格校验：Worker 仅暴露 `status`、`open_group`、`record`、`schedule_reminder` 和 `cancel_reminder` 五个动作；协调者暴露上述动作及 `dispatch`、`set_business_task_lifecycle`、`complete_task` 和 `cleanup_artifacts`。既有保留的 Codex Thread 在会话轮换或新建前仍持有创建时的工具 Schema，若调用已移除或越权动作将由 Runtime 边界直接拒绝，而通过最新角色指导引导使用保留动作。
