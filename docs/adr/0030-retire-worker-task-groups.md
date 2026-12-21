---
status: accepted
---

# 退役 Worker 飞书独立任务群（Plan B）

## 背景

随着 Agent Loop 工作台承接了任务监控、实时执行轨迹查看、直接向 Worker 追问和原生审批确认等能力，为单个 Worker 按需创建飞书独立任务群带来了不必要的复杂度与体验割裂：

1. Worker 触发高风险原生审批时自动建群，在飞书中产生大量一次性群聊，且需要跳转群链接才能点击审批；
2. 维护 Worker 群的自动过程播报（`WorkerChatTurn`、`worker_body`/`worker_working`/`worker_ended`）、群标题摘要和群代际同步增加了控制平面状态复杂度；
3. Worker 拥有 `open_group` 与 `send_group_message` 两个与飞书群强绑定的工具入口，放大了工具面与提示词复杂度。

## 决策

采用 **Plan B**：彻底退役 Worker 的飞书独立任务群，完整保留项目协调者的飞书项目群，并在不修改 SQLite schema（`PRAGMA user_version` 保持为 6）的前提下兼容存量数据。

1. **按角色收口宿主工具面**：
   - 从 `workerActionSchema`、`coordinatorActionSchema` 和 `projectActionSchema` 中移除 `open_group`。
   - 项目协调者保留 3 个宿主工具：`project_action`（9 个动作：`status`、`dispatch`、`set_business_task_lifecycle`、`complete_task`、`request_decision`、`resolve_decision`、`record`、`schedule_reminder`、`cancel_reminder`）、`send_agent_message` 与 `send_group_message`。
   - Worker 收口为 2 个宿主工具：`project_action`（4 个动作：`status`、`record`、`schedule_reminder`、`cancel_reminder`）与 `send_agent_message`，彻底移除 `send_group_message`。
   - Codex 动态工具注册、AGY MCP 桥接（`tools/list` 与 `tools/call`）、AGY 按角色系统引导以及控制平面边界均强制校验角色与工具匹配，使非法角色+工具组合不可达。
2. **工作台审批卡片 + 项目协调群提醒**：
   - Worker 触发原生审批或权限请求时，严禁调用建群逻辑。控制平面以 `chat_id = 'dashboard'` 将中断卡片幂等写入 `interrupt_cards`（`card_id = NULL`，不向 `actor_outbox` 插入待发卡片记录），并向所属项目协调群发送一条幂等的简洁文字提醒（包含业务任务标题或 Worker ID、审批类型、单行截断摘要以及前往 Agent Loop 工作台处理的引导，不含任何飞书任务群链接）。
   - 工作台审批卡片仅允许通过工作台通道处理，飞书回调针对 `chat_id = 'dashboard'` 的卡片直接拒绝。远端飞书卡片更新在 `card.cardId === null` 时安全跳过。
   - 项目协调者自身的飞书项目群建群、核验、退场重建、群消息发送与飞书审批卡片流程 100% 保持原样。
3. **控制平面与入口层清理**：
   - `GroupManager` 强制仅允许项目协调者建群，移除 Worker 群标题摘要与非协调者欢迎语。
   - `OutboxDispatcher` 移除 Worker 群实时播报链路；对非协调者（含遗留 SQLite 中仍带 `chat_id` 或遗留发件箱条目的 Worker）不向飞书发送任何消息，并将残留 `pending`、`sending` 与 `uncertain` 审批卡条目收敛清理，防止空闲对账循环空转。
   - `FeishuIngress` 的实时消息接收与断线回补，以及 `ActorReconciler.recover()` 的群可用性核验，均仅针对项目协调者执行。
   - `MailboxDriver` 对 Worker 仅匹配来自工作台直连输入（`dashboard:`）或协调者协作消息的原生问题回复，不再匹配旧飞书群输入。

## 取代范围

本 ADR 部分取代以下既有决策中关于 Worker 飞书独立任务群、Worker 群自动过程播报、`open_group` 及 Worker 使用 `send_group_message` 的约定：

- [ADR 0012](0012-on-demand-task-groups.md)（按需为 Worker 开群与审批自动开群部分）
- [ADR 0021](0021-worker-discussion-routing.md)（Worker 任务群本地讨论与路由部分）
- [ADR 0025](0025-agent-collaboration-tools.md)（Worker 自建任务群、Worker 群自动展示与 Worker 群消息工具部分）
- [ADR 0027](0027-role-scoped-codex-tools.md)（Worker 暴露 `open_group` 与 `send_group_message` 的工具集约定部分）

各历史 ADR 中关于项目协调群、星型拓扑协作消息、显式业务任务与角色边界校验的决定继续有效。

## 影响

- **零 schema 变更**：不修改 `owner.sqlite` 表结构与 `PRAGMA user_version = 6`，历史遗留的 Worker `chat_id`、`actor_outbox` 记录与历史 `interrupt_cards` 保持可读且不阻塞启动恢复。
- **更清晰的人机分工**：飞书项目群回归单一协调入口，Worker 的细节追问、实时轨迹与原生审批统一收口至 Agent Loop 工作台。
