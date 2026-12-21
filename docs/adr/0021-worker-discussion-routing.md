---
status: accepted
---

# Worker discussion routing

> **部分取代说明**：本 ADR 中关于 Worker 飞书任务群内本地讨论与路由的约定已被 [ADR 0030](0030-retire-worker-task-groups.md) 取代；Worker 现不再拥有飞书任务群，相关交互收敛至工作台与项目协调者。

本 ADR 细化并取代 ADR 0017 中 Worker report 统一进入协调者 Thread 的路由约定。

2026-11-14，项目所有者确认 Worker 在自己的任务群使用 grill-with-docs 与项目所有者讨论。中间问题和讨论留在 Worker 群。2026-11-20，项目所有者要求所有发给协调者的 Worker 汇报都由用户明确发起。

`project_action` 的 `report` 动作保存一个结构化 `routing` 字段。

- `intermediate` 表示普通问题和讨论。Runtime 要求 Worker 已经有任务群，把正文写入该 Worker 的 outbox，并且不写入协调者 inbox。
- `final` 表示最终结论。Runtime 将汇报写入协调者 inbox。
- `escalation` 表示必须协调的事项。`escalation` 必须是 `authorization`、`scope_change` 或 `blocker`，通过用户请求校验后写入协调者 inbox。

没有显式 `routing` 时，`result` 使用 `final`，`question` 和 `update` 使用 `intermediate`。要求同步的 `update` 必须显式使用 `routing=final`。

Runtime 从 Worker 任务中收集用户消息的 `messageId`、`chatId` 和 `senderId`，再合并汇报显式提供的 `sources`。最终汇报和升级汇报把这些来源放入 agent provenance。中间汇报把完整审计资料写入 SQLite `meta`，正文只进入 Worker outbox，不进入协调者项目报告。

路由先通过项目成员关系校验。Worker 不能为其他项目创建汇报。中间汇报没有有效任务群时失败关闭，不降级发送给协调者。跨群汇报使用 Worker 群明确请求汇报的所有者消息 ID 作为 `requestId`。Runtime 校验实际收到的消息及其当前群绑定。同一消息只对应一份汇报，投递记录与回执一起写入 SQLite。

这项决策只改变 Worker `report` 的去向。普通用户输入仍按任务群路由，原生问题、审批和权限请求仍使用原有路径。项目协调者仍只能通过 `announce` 发送协调群公告。

2026-11-20 的 [ADR 0024](0024-worker-result-delivery.md) 新增独立的 `deliver_result` 交付通知。Worker 明确登记成果后，Runtime 在匹配执行成功结束时自动写入协调者 inbox，不要求群或所有者汇报请求。本 ADR 对显式 `report` 的校验继续有效。普通 final 不构成交付声明。
