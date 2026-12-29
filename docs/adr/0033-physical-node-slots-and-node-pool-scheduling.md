---
status: accepted
---

# 物理机并发槽位与候选节点池延迟绑定调度

> **演进关系**：本 ADR 扩展 [ADR 0023](0023-worker-execution-identities.md) 中的 Worker 执行身份模型（将能力档位与物理机归属解耦，已落户 Worker 仍永久保持执行身份与节点亲和性），扩展 [ADR 0028](0028-actor-control-plane-and-relational-storage.md) 与 [ADR 0032](0032-project-management-tools-and-state-model.md) 中的控制平面调度与工具契约（升级至 Schema v13 与 Tool Contract v6），并升级 [ADR 0031](0031-supervisory-workbench-architecture.md) 中的工作台槽位视图与节点状态呈现。

## 背景

此前 Agent Loop 存在四类调度与资源利用问题：

1. **自然语言限流不可靠**：依赖提示词或项目规则让协调者手数并发数时，模型会漏数或跨回合遗忘，无法提供硬性并发上限。
2. **跨项目与跨后端无法统筹**：旧 `maxConcurrentWorkers` 按后端路由键（如 `codex`、`agy@neo`）分别计数。同一台物理机同时跑多个项目或多个后端时，总负载缺乏统一天花板。
3. **派单即绑定节点造成队头阻塞**：旧派单工具把 `node` 写进静态执行档位。当目标物理机占满而同项目其他候选物理机空闲时，新任务被迫干等，协调者也无法在不重派的前提下改单。
4. **等待人工审批期间空占算力**：Worker 触发原生审批、权限确认或问答后已完全阻塞等待人工操作，但仍长期占着物理机槽位，拖慢后续任务推进。

## 决策

### 1. 按真实物理机跨项目统一槽位

并发上限从路由键改为按真实物理机配置：本机 `local` 通过 `execution.maxConcurrentWorkers`（单数字全局默认或按物理机名映射的对象）配置，远端节点通过 `execution.nodes.<name>.maxConcurrentWorkers` 或映射表配置，节点级配置优先于顶层映射。

- 同一台物理机上的所有项目、所有后端（`codex` 与 `agy`）共享同一份运行槽位计数。
- 项目协调者不占用 Worker 槽位，保证指挥与分诊永不被 Worker 队列饿死。
- 校验阶段明确拒绝旧按后端路由键（如 `codex`、`agy`、`agy@neo`）配置的限流项，启动或热重载时直接报错提示改为物理机名。

### 2. 两级候选节点池与按序有槽即派的延迟绑定

将 Worker 执行身份拆分为不变的 `capability`（`backend`、`model`、`reasoningEffort`）与可延迟落户的 `placement`：

- **项目默认池**：每个项目通过 `project.nodePool` 声明有序候选物理机列表，未配置时默认为 `["local"]`。
- **任务级收窄**：派单时协调者只从允许列表选择能力档位，默认继承项目节点池；仅任务存在特殊环境依赖时显式传入 `candidateNodes`（须为项目节点池子集）。
- **延迟绑定与永久亲和**：未开工的 Worker 以 `placement: { kind: "unbound", candidateNodes }` 持久化，不伪装成 `local`。调度器按候选池顺序查找首个兼容后端且存在空闲槽位的物理机，预占槽位并在真正创建底层会话成功后原子写入 `placement: { kind: "bound", node }`。一旦落户，该 Worker 后续全部回合、暂停恢复与重启永久绑定该物理机，仅显式执行迁移可变更。

### 3. 干净建单失败自动切机与不确定状态锁死

在尝试于某个候选物理机创建新线程时区分两类故障：

- **干净失败**：错误确认未在远端留下副作用（如 `cleanCreation` 标记或连接建立前拒绝），控制平面立即释放该机槽位预占，保持 Worker 为 `unbound` 并按序尝试候选池中的下一台物理机。
- **状态不确定**：调用超时或中途断连、无法确认远端是否已创建会话或启动执行时，保留已落盘的 `execution_node` 锁定该物理机（不解绑、不切机），并交由既有 `durable_operations` 屏障与对账恢复流程核对，防止在两台物理机上重复执行同一任务。

### 4. 等待原生审批与问答释放槽位，回复后即时恢复

- 运行中的 Worker 挂出原生审批、权限确认或问答请求时，控制平面将其移出该物理机的槽位占用集合，并计入 `suspendedTaskIds`，立即唤醒等待该机的其他 Worker。
- 人工通过工作台或飞书完成审批或回答原生提问后，响应立即回送底层执行器恢复执行，无需重新排队（避免触发审批超时）；若原物理机槽位已被其他任务占满，系统允许该次短暂超额，但立即停止向该机派发新普通任务，直至活跃数回落到上限以内。超限状态在工作台槽位面板中标注为“审批恢复回弹”。
- 人工工作台直连追问（`user_followup`）保持最高排队优先级与单机 `limit + 1` 应急超额通道，避免满载时人工追问被普通队列阻塞。

### 5. 四级优先级与未开工排队干预

定义统一的四级有效槽位优先级：`user_followup`（人工追问优先） > `high` > `normal` > `low`，同级按 `queuedAt` 与 `taskId` 稳定排序。

- 派单时支持传入 `priority`（`high`、`normal`、`low`，默认 `normal`）。
- 新增 `manage_worker(action: "update_queued")` 动作，允许协调者对尚未落户开工（`unbound`）的排队 Worker 修改 `priority`、更新派单说明（`prompt`）、调整 `candidateNodes`，或通过 `hold: true/false` 暂挂与恢复排队；一旦 Worker 已绑定物理机启动，调用该动作直接拒绝。

### 6. 两阶段重启恢复、热重载与可观测性

- **两阶段重启恢复**：进程重启时，第一阶段先恢复协调者与已绑定物理机的历史 Worker（按人工追问优先顺序），重建各机真实占用；第二阶段再按四级优先级与 `queuedAt` 顺序唤醒未绑定 Worker，防止新排队的未落户任务在重启瞬间抢占历史任务的物理机槽位。
- **热重载**：允许在线修改 `execution.maxConcurrentWorkers`、`execution.nodes.<name>.maxConcurrentWorkers` 与 `project.nodePool`，变更生效后立即触发槽位重算；变更远端 SSH 拓扑（如 `sshTarget`）仍要求重启。
- **Schema v13 与 Tool Contract v6**：在 Schema v12（外部 GitHub 监听表）基础上升级至 Schema v13，为 `actors` 增加 `candidate_nodes_json`、`queue_priority`、`queued_at` 列并将 `execution_node` 放宽为可空；Tool Contract 升级至 v6，空闲协调者自动轮换加载新版工具定义与不含节点的允许能力档位。
- **工作台诚实呈现**：`DashboardExecutionIdentity.node` 改为 `string | null`，附带 `placementStatus`、`candidateNodes` 与 `queuePriority`；工作台在任务行、看板卡片、抽屉标题、执行者列表、输入框目标栏与排障面板中对未绑定 Worker 统一显示“待分配”，槽位弹窗按物理机展示跨项目占用明细、释放槽位计数、回弹标记、本机排队与跨节点共享等待池。

## 影响与兼容

- **历史已落户执行者无损保留**：Schema v12 到 v13 迁移将全部存量 Worker 保留为已绑定原物理机（`queued_at` 回填为 `dispatched_at`，`queue_priority` 回填为 `normal`），同时完整保留既有 31 张表（含外部监听表）与外键一致性，现有会话、线程与节点亲和性不受影响。
- **过渡期 `execution.node` 兼容**：派单工具在过渡期内继续接受单节点 `execution.node` 写法，并在边界层等价映射为单元素 `candidateNodes: [node]`（与项目 `nodePool` 做相同的子集校验）；同时传入且值不一致时在边界直接拒绝。
- **废弃旧按路由键限流**：不再支持在 `execution.maxConcurrentWorkers` 中填写 `codex`、`agy` 或 `agy@<node>` 等路由键，所有限流配置统一收敛到真实物理机名。
