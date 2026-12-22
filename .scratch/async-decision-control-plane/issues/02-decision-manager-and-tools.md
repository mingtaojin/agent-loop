Status: ready-for-agent

# 02 控制平面 DecisionManager、工具契约与原生审批解耦

参考规格：[../spec.md](../spec.md) 第 4 节  
前置依赖：`01-schema-v6-and-decision-domain.md`

## 目标

在控制平面落地决策状态机、多通道扇出编排、协调者结构化决策工具动作、1000 字群消息护栏，以及解除底层原生审批对飞书身份的硬编码。

## 涉及模块

- `src/ports.ts`：定义窄接口 `CommandPort`（`resolveDecision`、`resolveNativeApproval`、`updateBusinessTaskTrust`、`getIntakeRules`、`previewIntakeRules`、`saveIntakeRules`）与可插拔 `DecisionChannelAdapter`。
- `src/control/decision-manager.ts`（新增）：实现 `requestDecision`（含 `replaceExisting` 原子取代旧待办并触发旧通道 `closing`）、`cancelDecision`、`resolveDecision`（单事务校验版本与幂等键 -> 落盘 -> 写 `decision_resolution` 至协调者 `actor_mailbox` 并唤醒 -> 扇出关闭所有外部通道 -> 调度 `statusSurface` 刷新）、`updateBusinessTaskTrust`（落盘并通知协调者）。
- `src/tools.ts` 与 `src/control/project-commands.ts`：
  - 协调者 `project_action` 新增 `request_decision`、`cancel_decision` 与 `status(section: 'decisions')`，并在 `business_tasks` 返回中附带当前信任档位与开放待办 ID；Worker 角色硬拒上述写动作。
  - `set_business_task_lifecycle` 归档为 `historical` 时若存在 `open` 决策中断则硬拒。
  - 协调者 `send_group_message` 增加 1000 字硬上限护栏，超长报错并引导落盘产物后改用 `request_decision`。
- `src/control/interrupt-manager.ts`：改造 `approve` 支持通用受控来源通道与操作者标识，确保本地与未来 App 提交原生审批后与飞书卡片共享同一栅栏并同步关闭飞书卡。
- `src/control/reconciler.ts` 与 `src/control/runtime.ts`：将 `DecisionManager` 接入主控周期对账（补偿未发/未关投影）并向 `LiveExecution` 发布 `decision_updated` 与 `trust_updated` 事件。

## 验收标准

- 新增 `test/decision-manager.test.ts` 与 `test/decision-tools.test.ts` 覆盖：
  1. 重复发起待办未带 `replaceExisting: true` 被拒；带 `replaceExisting: true` 时旧待办置 `superseded` 且触发通道闭卡；
  2. 存在开放待办时禁止归档业务任务；
  3. 并发双端同时提交同一版本决策时仅首单成功、次单返回 `already_resolved` 或 `stale_version`；
  4. 协调者 `send_group_message` 超过 1000 字被硬拒；Worker 无法调用 `request_decision`；
  5. 非飞书通道提交原生审批可正常通过连接纪元栅栏并触发飞书卡关闭。
- `npm run check && npm run build && npm test` 全绿。

## Comments

- 2026-12-15：已完成实现与验证（`CommandPort`、`DecisionChannelAdapter`、`DecisionManager`、协调者 `request_decision` / `cancel_decision` / `status.decisions`、未决待办归档守卫、1000 字群消息硬上限、`InterruptManager.approveFromCommand` 与 SSE 控制事件推送）；定向测试全部通过，并同步更新 `test/project-codex.test.ts` 协调者工具数契约（8 -> 10，并校验 Worker 不泄露新动作）。
