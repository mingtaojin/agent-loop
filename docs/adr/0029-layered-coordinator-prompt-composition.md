---
status: superseded
---

> **演进说明**：外置全局基座覆写（`engineering.coordinatorPromptPath`）、项目协调者叠加层文件（`projects[].coordinatorPromptPath`）与代码内置重复平台底线已退役。提示词体系已收拢为三层极简结构：角色说明（默认内置 `prompts/coordinator.md`、`prompts/worker.md`，并对称支持在 `config.json` 中通过 `prompts.coordinator` / `prompts.worker` 指定本地 Markdown 文件单文件替换、热读生效）→ 当前项目与运行环境（极简项目说明 + 运行环境与 MCP 引导）→ 每轮动态注入的实时盘面与数据库生效规则（原生区分项目全员与协调者私有范围，支持随时热改）。

# 协调者分层提示词组合（Base and Overlays）

## 背景

随着 Agent Loop 同时托管多个差异化项目，原先通过 `engineering.coordinatorPromptPath` 整份替换（Replace）全局 `prompts/coordinator.md` 的单层设计不再适用：

1. 项目特定流程、选型偏好与全局平台编排纪律耦合在同一文件中，跨项目难以复用且易漂移；
2. 提示词与运行时指令中重复手写工具参数结构，且将动态实例信息（`taskId`、`directory` 等）置于固定规则之前，破坏了 Prompt Prefix Caching；
3. 运行期单个提示词文件出错会直接中断协调者唤醒，缺少按项目故障隔离和 Last-Known-Good 兜底，也缺少诊断命令对各协调者有效装配来源与哈希的可见性。

## 决策

将协调者提示词重构为 **Base and Overlays（基座与叠加层）** 的 **Layered Prompt Composition（分层提示词组合）** 架构，定制方式从 Replace 改为 Append：

1. **职责分层与指令层级（Instruction Hierarchy）**：
   - **全局基座（Global Base）**：由内置 `prompts/coordinator.md`（或可选 `engineering.coordinatorPromptPath`）与不可覆盖平台硬契约组成，全项目共享且精简，以 `src/tools.ts` 的 Schema-Driven Tool Definitions（含 Zod `.describe()` 导出的 JSON Schema）为参数单一事实源，仅描述平台工具编排契约、角色权限边界与不可覆盖通用纪律。
   - **项目协调者叠加层（Project Coordinator Overlay）**：在 `projects[i].coordinatorPromptPath` 可选挂载，形成 Scoped Instructions——仅以 Append 方式注入该项目协调者，绝不泄漏给 Worker，与面向协调者和 Worker 共享的 `projects[i].instructions`（项目共享背景说明）清晰解耦。拼装时显式声明指令层级：若叠加层与全局基座冲突，一律以全局基座为准。
2. **稳定前缀顺序（Stable Prefix）**：
   - 严格按 `工具定义 → 全局基座提示词 → 项目协调者叠加层 → 项目共享背景与动态运行环境` 固定顺序装配，确保多项目协调者共享逐字节一致的工具定义与全局基座前缀，最大化复用 Prompt Prefix Caching。
3. **热重载、Last-Known-Good 与按项目故障隔离**：
   - 全局基座与各项目协调者叠加层均支持免重启热更新（包括原地编辑提示词文件及热改 `config.json` 路径）。
   - `CoordinatorPromptRegistry` 分别为全局基座与每个项目维护独立的 Last-Known-Good 快照：运行期文件缺失、清空或读取失败时记录诊断并沿用上次有效快照，文件恢复后自动刷新；配置热重载按项目独立校验叠加层路径，单项目故障仅隔离于该项目，不阻断全局配置或其他项目更新。
   - 继续基于装配后的完整提示词 SHA-256 哈希做 Content-Hash Drift Detection：修改单项目叠加层仅触发该项目协调者下一轮增量重投递，修改全局基座覆盖所有活跃协调者。
   - 在 `doctor` 与 `status` 诊断命令中暴露每个协调者的有效装配来源（base、overlay、projectSharedContext）、角色层哈希、完整指令哈希、已投递哈希与待刷新状态。

## 影响

- 不改变 SQLite schema 或外部三工具名称，向后兼容现有 `engineering.coordinatorPromptPath` 配置；
- 原有“运行期清空提示词文件直接报错中止唤醒”的行为升级为“记录诊断 + Last-Known-Good 兜底并按项目隔离”；
- `status` 命令采用容错配置读取，确保即使磁盘上某项目叠加层损坏，运维仍可通过 `status` 看到各协调者的精确诊断与故障详情。
