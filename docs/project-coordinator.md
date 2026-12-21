# 配置项目协调者

项目群就是用户与该项目协调者交流的入口，可以在这里讨论想法、澄清需求和交办工作。协调者负责接单分流、授权把关、委派 Worker、成果核查和收尾记账，任务创建或委派本身不代表已获开发授权。

每个项目通过自己的轻量协调者接单、把关授权并推进任务。具体调查、需求澄清、开发和常规验证由单个 Worker 端到端使用 `poteto-mode` 完成，仅在用户要求、高风险改动或交付证据存在缺口时再另派独立验证。用户只在项目协调群交办，包括没有 Issue 的 Bug 和新需求。GitHub 收集作为协调者证据，Runtime 不自动创建普通执行任务。CLI 和私聊不再接单。

Worker 不拥有独立的飞书任务群（见 [ADR 0030](adr/0030-retire-worker-task-groups.md)）。日常需求交办与决策在项目协调群或 Agent Loop 工作台进行；Worker 触发原生审批或权限请求时，由工作台审批卡片承载，并在项目协调群发出简洁提醒。

## 配置项目

首次建立本地项目协调群前，管理员必须在 `projects` 显式登记项目。空数据库仅配置 `engineering.projectRoot` 不会自动为每个目录建群。发现根目录只提供工程候选，GitHub 和历史请求确定项目归属时仍可复用相应协调者。项目身份按实际目录持久保存，重启复用原协调者。本地发现不扩大 GitHub 采集范围。

需要明确仓库归属、接手条件或项目规则时，在 `projects` 配置项目。目录相对于配置文件解析，必须已经存在。纯本地项目可以设置 `repositories: []`。

```json
{
  "execution": {
    "coordinator": {"backend": "codex", "model": "gpt-6-astra", "reasoningEffort": "high"},
    "worker": [{"backend": "codex", "model": "gpt-6.1-sol", "reasoningEffort": "xhigh"}],
    "backends": {"codex": {"executable": "codex", "approvalPolicy": "on-request", "sandbox": "workspace-write", "requestTimeoutMs": 120000}}
  },
  "projects": [
    {
      "id": "product",
      "name": "Product",
      "directory": "../product",
      "repositories": [
        {"name": "example/frontend", "labelsAny": ["agent"], "assigneesAny": ["automation-account"]},
        {"name": "example/backend", "labelsAny": ["agent"], "assigneesAny": []}
      ],
      "instructions": "优先处理 priority:urgent。用户保留亲自审核的 PR 等待确认。"
    }
  ]
}
```

每个项目的 `instructions` 是可选字段，只用于补充该项目特有的授权与边界规则，通用协调行为由全局协调者提示词提供。

仓库可以设置标签、账号或 `criteria`。设置标签或账号时，Issue 带任一指定标签，或者被指派给任一指定账号，即满足这部分条件。账号比较不区分大小写，标签按原文匹配。仅设置 `criteria` 时使用其收集条件。首次运行会接手符合条件的存量未关闭 Issue。PR 不作为 Issue 接手。

仓库条目可添加可选的 `criteria`，在标签或指派条件之外再应用普通收集过滤。例如 `{"name":"crysound/OpenTest","assigneesAny":["mingtaojin"],"criteria":{"taskTypes":["bug"]}}` 仅接手同时指派给该账号且分类为 Bug 的 Issue。类型分类沿用 `nativeTypes` 和 `typeLabels`；省略 `criteria` 时保持原来的不限类型行为。

同一仓库只能属于一个协调项目。未显式配置项目的仓库使用顶层收集条件，确定工程后交给该项目的协调者；不能直接启动 Worker。只有来源配置中明确的仓库会被采集。显式项目仓库无需重复出现在顶层 `repositories` 中；需要 Runtime 管理独立工作树时，可继续配置本地路径和基线。

配置在启动时加载。启用实际配置前，按[本机服务操作](agents/operations.md)执行切换并核对。源码测试不代表正式实例已经启用。

协调者和 Worker 使用实例级 `execution` 配置。`execution.coordinator` 指定协调者配置，`execution.worker` 是非空的完整配对允许列表，所有项目共用该配置。旧单配置可加载为只含一项的允许列表。Agent Loop 不提供单独的验证角色，常规验证由 Worker 使用 `poteto-mode` 端到端完成，确需独立检查时再按例外单独派单。执行配置和 `engineering.coordinatorPromptPath` 的变化由 watcher 热重载，协调者在下一次调用或唤醒时使用新配置；Worker 创建后固定使用保存的执行配置。

模型名必须能由本机 Codex 解析。Runtime 不按名称猜测模型家族，也不默默更换不可用模型。Worker 任务在创建或接管 intake 时保存完整 `workerExecution` 身份与派单来源。后续多轮、暂停恢复、provider 迁移和服务重启均沿用保存值。允许列表变化或删除仅限制新 Worker。`status` 的 `workerExecutionProfiles` 与协调者每轮上下文提供当前候选。派单必须显式携带完整 `execution`，即使允许列表只有一项。

历史 Worker 只从完整有效的 `project-task-model:<taskId>` 与 `project-task-effort:<taskId>` 恢复原配对，身份来源保留这两个键。缺失、半项或非法值会生成一次协调者执行身份阻塞事件，保留群、Thread、原生审批、暂停状态及 held 输入。Runtime 不执行该 Worker，也不使用当前默认补值。Thread 当前设置不能证明历史原选择。

## 对话与角色指导

Runtime 为项目建立一个协调 Task 及项目群。协调者默认使用 `prompts/coordinator.md`，也可以通过全局 `engineering.coordinatorPromptPath` 指定自定义提示词文件；Worker 固定使用内置 `prompts/worker.md`。用户在项目群交办或补充材料。CLI submit、answer 和私聊接单已经移除。`status --request-id` 保留为旧 CLI 请求的只读查询。

GitHub 和历史接单记录保留原文、来源和附件，不自动创建执行 Thread、工作区或任务群。项目不明确时保留问题和现场，不回退到无项目执行。

协调者派单携带目标、背景、范围、禁止动作、验收及交付要求，并根据创建时的相关对话选择一个允许的完整 `execution` 配置。接单请求通过 `dispatch` 的 `intakeTaskId` 原地转为 Worker，保留请求身份、原文、附件和范围回答。项目群直接交办的子任务仍可使用普通 `dispatch`。共享项目入口本身不是隔离工作树。

模糊的新需求先交 Worker 调查和澄清，本轮不实施业务代码。Worker 使用 grill-with-docs 查明已有事实，整理需求文档和待决问题。协调者把问题、证据、选项、影响和建议带回项目群，再将实际用户答复及消息、群和发送者来源交回原 Worker。已解决的问题不重复问。

GitHub Feature 和 Agent 消息是工作材料。协调者依据用户指示、项目规则和已有授权判断调查还是实现，将允许和禁止的范围写入任务说明。`dispatch` 不要求业务模式、授权消息、Issue 版本或范围指纹。目标、背景、范围、已有决定、验收和交付是任务说明的写作指导，不是额外的必填字段。

用户要求“只讨论、不实现”时，结论齐备也不自动进入开发，直到用户改变该限制。“少发消息、只在需要决策时发消息”减少日常进度噪声，必要问题与文档确认仍需完成。需求变化先记录与当前约定的差异，只澄清受影响的事项。普通业务回答不是原生工具批准。协调者的原生审批绑定具体请求与项目群，Worker 的原生审批通过工作台审批卡片处理，均不能通过项目消息代为批准。

Issue 评论先交协调者判断影响，再按需转给原 Worker。Worker 使用 `send_agent_message` 主动向协调者发送进展、阻塞、重要变化和成果。协调者使用同一工具向自己的 Worker 发送指导。消息接受后立即安排接收者处理，不等待发送者结束本轮。普通最终答复、记录和群消息不会自动成为 Agent 消息。

`send_agent_message` 接收 `requestId`、接收方 `taskId`、`text` 和可选 `references`。引用可以是资料位置，也可以是实际用户消息的 `{messageId,chatId,senderId}`。Runtime 校验结构化用户引用，将原文和真实来源随消息保存。代理转述不成为用户授权。Worker 之间及跨项目通信被拒绝。

协调者通过 `send_group_message` 选择发送给项目群内用户的内容，包括回复用户直接提问。普通最终答复不自动发到协调群。Worker 不再拥有飞书任务群，也不暴露 `send_group_message` 工具；用户可在 Agent Loop 工作台查看 Worker 实时轨迹、发起细节追问或处理原生审批。原生问题、审批、权限请求和系统异常保留各自渠道。

两种消息均返回原投递 ID 和当前实际状态。重试相同请求读取当前 inbox 或 outbox 状态，不重复入队。显式群消息固定接受时的群与代次，不随重绑转发到新群。未知群发送结果保持 `uncertain`，不会盲目重发。

旧 `report` 和 `deliver_result` 记录仍可查询。已经接受的输入保持原 ID 并继续恢复。没有已接受投递的旧待交付声明归档为未提交，声称已发布却缺少投递证据的记录显示未解决，不补发历史 final。

## 项目工具

新正式 Thread 按调用方角色提供工具面：项目协调者拥有 `project_action`、`send_agent_message` 和 `send_group_message` 三个工具；Worker 仅拥有 `project_action` 与 `send_agent_message` 两个工具。工具从当前 Thread 确定调用方，Runtime 与适配层在边界按角色 Schema 校验权限与参数，不能在参数中冒充另一个 Task。Worker 的 `project_action` 仅暴露 `status`、`record`、`schedule_reminder`、`cancel_reminder` 四个动作，不包含协调者专属动作，且已移除 `open_group`。

| action | 作用 | 允许角色 |
| --- | --- | --- |
| `status` | 查询项目、任务、业务任务、决策、消息与持久记录 | 项目成员 |
| `dispatch` | 携带可选 `source` 或 `businessTaskId` 原子登记/关联业务任务，并创建 Worker | 协调者 |
| `set_business_task_lifecycle` | 显式归档或重开业务任务生命周期 | 协调者 |
| `complete_task` | 记录 Worker 当前约定工作的完成或终止结论 | 协调者 |
| `request_decision` | 登记结构化待决策并可选镜像同步至项目群 | 协调者 |
| `resolve_decision` | 关闭已答复或已过时的结构化待决策 | 协调者 |
| `record` | 按 scope 追加带项目版本的记录（Worker 仅写入自身任务范围） | 项目成员 |
| `schedule_reminder` | 安排一次性定时自我唤醒提醒 | 项目成员 |
| `cancel_reminder` | 取消待触发提醒（当前待触发提醒已随上下文提供） | 项目成员 |

修改动作携带稳定的 `requestId`。同一调用方使用相同 ID 和内容重试，返回原操作确认；更换内容会报冲突。历史 record 回执也只返回记录确认，不重新暴露过去保存的整份项目状态。`record` 同时携带 `expectedVersion`，版本不符时先重新读取，再决定如何更新。

默认 `status` 返回有界概览。Worker 只能读取自己的任务详情、关联 Issue 和评论，以及对自己可见的记录。其他任务的输出、资源和原生请求正文不进入其结果。协调者可显式查询本项目任务详情。过滤先于分页，counts 表示调用方可见的数量。完整历史按 `section` 分页，支持 `issues`、`comments`、`records`、`tasks`、`intakes`、`closeout`、`messages` 和 `business_tasks`。`offset` 从零开始，`limit` 默认 20、最大 100。继续读取 `nextOffset`，不要把概览当作全部历史。

```json
{"action":"status","section":"records","offset":0,"limit":20}
```

消息工具是独立工具名，不是 `project_action` 的 action。

旧 Thread 无法补注册动态工具。Runtime 为项目成员提供任务限定的本机客户端命令，接收动作 JSON 文件，调用相同接口。命令只在该任务活跃执行时有效。能力文件不能读取、复制或在任务间共享。管理调用保留 `project-client <capability-file> <action-json-file>`，具名消息使用 `project-client <capability-file> send_agent_message <arguments-json-file>` 或 `send_group_message`。

### 选择记录范围

record 的 scope 与作者分别保存。

| scope | 可见范围 | 可写入角色 |
| --- | --- | --- |
| `{"kind":"project"}` | 本项目所有成员 | 协调者 |
| `{"kind":"task","taskId":"<目标 Task>"}` | 目标 Task，以及可显式查询的协调者 | 目标 Worker，或本项目协调者 |
| `{"kind":"coordinator"}` | 协调者 | 协调者 |

省略 scope 时，Worker 写入自己的任务范围，协调者写入协调者范围。目标必须已经属于同一项目。协调者将选定资料写到目标 Worker 的任务范围，或通过 `send_agent_message` 交接。Worker 不因此获得作者的其他记录。

当前记录按 scope 和 key 的组合取最新值。两个任务可以各自使用同一个 key。`expectedVersion` 仍使用项目级 version，其他任务写入可能引起版本冲突。重新读取并修改请求内容时使用新的 requestId。

旧记录保留原文。没有 scope 的旧记录只供协调者显式查询。它们不进入任何成员的自动上下文。record 返回 accepted、requestId、key、version 和已保存的 scope，不返回其他项目资料。

角色指导和配置规则保持稳定；跨周或永久性的项目级铁律应保存在项目协调者叠加层（`project.coordinatorPromptPath`）。可见记录在实际 start 或 steer 输入中采用双桶热注入，按调用方可见范围隔离：

- **常驻规则桶**：位于 `project` 或 `coordinator` 范围、键名以 `rule:`、`policy:` 或 `pin:` 开头（不区分大小写）的最新记录常驻热上下文，不会被常规任务记录挤出。单条正文最多 2000 字符，正文总预算 8000 字符（且序列化总长上限 12000 字符）、最多 32 条；超预算时按最新优先严格截断较旧条目并附带省略键名提示，完整历史仍可通过 `status` 的 `records` 分页读取。Worker 仅可见 `project` 范围常驻规则，不可见 `coordinator` 范围；`task` 范围记录始终不进入常驻桶。
- **动态活跃桶**：其余可见记录最多保留 8 条、每条正文最多 2000 字符。系统先无条件保留最新 2 条记录防止最新决策被挤出，其余槽位优先保留与当前 `active` 业务任务匹配的记录（协调者匹配全部活跃任务，Worker 仅匹配自身所属活跃任务，按目标记录键、任务范围、关联 ID 及截断后正文子串匹配），剩余槽位按最新版本补齐。

记录写入不会创建 Turn，也不会因全局版本改变而更新无关任务的上下文或加载状态。协调者的自动上下文只包含共享记录及自身范围的记录，其他任务详情按需查询。

过滤作用于 Runtime 提供的项目资料，不清除原 Thread 已经收到的历史，也不构成共享工程目录的文件访问隔离。每个 Task 继续使用原有持续 Thread。

### 保存需求决定与开发交接

项目自己的文档版本、决定、来源、授权和下一步通过现有 `record` 保存。文档负责描述需求，记录引用文档和具体变化，不再复制整份规格。下面的示意记录把选定交接资料提供给已存在的 Worker。目标 Task、路径、消息身份和版本须替换为当前项目的真实证据。`expectedVersion` 使用刚读取的项目版本。

```json
{
  "action": "record",
  "requestId": "d279fb3e-4d62-4192-91da-1968e189ed20",
  "expectedVersion": 8,
  "scope": {"kind": "task", "taskId": "<worker-task-id>"},
  "key": "export-v3-development-handoff",
  "text": "需求 .scratch/export/spec.md v3，提交 <commit>；确认范围：导出当前筛选结果；不做：定时导出；验收：列顺序和数量与筛选一致；未决：无。用户文档确认来源 <message-id-1/group-id/sender-id>，开发授权来源 <message-id-2/group-id/sender-id>，原文及范围见这两条输入。协调者判断：可交接实现；下一步：原 Worker 在独立分支完成开发与验证并提交结果。"
}
```

仍在澄清或仅讨论时，记录实际未决问题与“本轮只调查和文档，不实现”，不要写成已获授权。开发派单引用这条记录及其需求版本，并携带禁止动作与验证交付要求。记录中的代理判断不能替代实际用户决定。新建、恢复或更换协调会话先查 `status` 和相关记录，再核实现场、原 Worker 与 PR，沿用有效授权及暂停限制。

### 公共提示词如何生效

同一实例的项目协调者默认共用代码目录中的 `prompts/coordinator.md`，也可以在顶层配置 `engineering.coordinatorPromptPath` 全局覆盖所有项目的协调者提示词。该路径相对于配置文件解析，必须指向可读且非空的文件。Worker 始终使用内置 `prompts/worker.md`。各项目的 `instructions` 保持可选，只补充项目特有的授权与边界，不重复通用协调流程；公共模板不授予跨项目的合并或部署权限。其他安装实例需要各自配置或发布对应文件，只更新一个工作树不会影响其他实例。

`src/loop.ts` 在建立正式 Thread、检查已有 Thread 和下一次唤醒投递输入时实时读取当前角色提示词文件，再拼接项目指导和执行环境。通过修改配置中的 `engineering.coordinatorPromptPath`（由 watcher 热重载）或原地编辑提示词文件，保留的协调者 Thread 都会在下一次检查或唤醒时自动收到新指令，无需重建会话。配置路径删除后会自动回退到内置 `prompts/coordinator.md`。如果配置的协调者提示词文件在运行中被清空或无法读取，Runtime 会显式报错，不会静默回退或投递空指令。源码入口从源码目录定位 `prompts/`，编译入口从 `dist/src/` 回到安装根目录的 `prompts/`，部署时仍需保留这两个内置 Markdown 文件。项目成员不使用普通任务的 `engineering.promptPath`；Task 中保存的旧 prompt 不是角色指导的读取依据。

`src/adapters/codex.ts` 在 `thread/start` 传入 `developerInstructions`。检查保留 Thread 时，指导发生变化会通过 `thread/resume` 传入当前内容；后续 `turn/start` 和 `turn/steer` 同时携带当前 Runtime 指导。正在运行的轮次不会因修改文件而立即重写已执行的行为，暂停任务也不因此恢复。保留 Thread 的动态工具限制与上文的本机客户端回退仍然适用。

这些是加载与投递机制，不保证模型逐次遵守规则。源码、编译入口的隔离检查与场景核对见[共享需求工作流验证](verification/shared-requirement-workflow.md)。本改动不代表正式实例已发布或重启。

## 事件触发和恢复

项目关系、决定与请求回执通过现有 SQLite 写入者保存。协调者会话在累计完成轮次达到上限且处于空闲、无待决原生请求及未投递输入时，由 Runtime 静默归档并解绑旧 Thread，不产生无事件唤醒；下一条真实事件到达时自动建立新代次正式 Thread，仅在首轮启动前（`turnId` 为空且本代次完成轮次为 0）自动附带一次数据库聚合的确定性换班快照（包含最新活跃业务任务及关联 Worker 摘要、未决待决策、常驻规则键清单与待触发提醒计数），首轮进入执行后的回合内 steer、同线程重试及后续轮次均自动收敛为单行轮转提示，不重复膨胀上下文。升级时，已经存在的正式任务依据保存的工程资源原地纳入协调，保留群、Thread、待处理输入、审批、资源和暂停或失败状态。尚未执行的旧任务作为接单请求交给协调者决定。无法确定项目的历史任务保留现场并等待澄清，不继续无项目归属的执行。`status` 的 `intakes` 分页保存未派发请求入口。

Runtime 不生成定时监督提醒。显式 Agent 消息、项目群用户输入、原生请求、执行异常、GitHub 更新及必要生命周期事件继续进入原协调者 Thread，运行中追加输入，空闲时启动下一轮。没有新事件时协调者持续等待，静默本身不证明任务失败。正常轮询仍负责观察执行状态、投递已有输入和有限恢复，不因时间流逝制造协调任务。具体核查、调整与恢复由协调者按当前提示词与现场事实决定。

当前项目配置不含监督间隔。显式配置和持久项目 catalog 的兼容入口只接受并移除历史合法 `supervisionIntervalMs`，不生成默认值；其他未知设置仍拒绝。正常保存 catalog 后旧字段消失，不改写用户配置文件。

升级后，身份、来源和生成事件标识均匹配的旧自动用户消息副本、最终答复副本和监督提醒，在尚未尝试投递时标为终态 `dropped`。原始 payload、退役原因及已有错误保留，不再因重启、暂停恢复或附件重试投递。已送达历史不变；`delivering` 和 `uncertain` 继续按已见输入 ID 对账，不能宣称撤回，也不盲目重发。旧消息若已经进入模型历史，升级不能从历史中删除它。

正常活动检查和动态工具校验使用当前连接的 Turn 身份与轻量状态，不读取完整历史。启动恢复、终态、结果未知的输入和审批仍需完整核对。轻量活动证据不包含历史输入 ID，不能据此宣称未知输入已投递。

单个请求超时只使该请求结果不确定，保留其他 Thread 和原生审批的连接身份。超时的 thread/resume 在原结果未知时不重发，后到的原响应可以解除该 Task 的等待。真实进程退出、协议损坏或写通道故障才使共享连接失效。重建连接后，按实际任务需要恢复原 Thread，缺失的旧 Thread 不阻止其他任务恢复。未知输入和审批不自动重放。

## 交付与清理

各项目的实际授权决定能否自动合并、关闭 Issue 和清理，公共角色指导本身不授予这些权限。已获项目授权时，约定验证、仓库检查和业务决定满足后，由 PR Owner 执行合并。协调者核对实际合并状态，完整目标满足后按授权关闭 Issue，保留交付说明与证据。GitHub 操作由 Agent 使用可用工具执行。Runtime 不将 PR 阶段编码为固定工作流。部署需要独立授权。

协调者在确认交付物已妥善保留且现场不再需要后，调用 `cleanup_artifacts` 释放任务专属产物目录；Worker 自建的 Git 工作树按工程规范核查清理。

## 验证

任务结束和新产物目录的工具参数、保护范围及恢复行为见[任务收尾](task-closeout.md)。可重跑验收使用 `npm run verify:closeout`，测试真实 SQLite、文件、Git 和占用资源的子进程，模型与飞书为受控替身。真实模型、飞书及业务实例清理不在该测试结论内。

需求及验收场景见[项目协调者规格](../.scratch/project-coordinator/spec.md)。隔离 Runtime 测试使用真实 SQLite 和受控平台接口，协议测试运行实际适配器及子进程。真实模型探针使用独立临时项目，不对业务仓库或任务群操作。结果分别记录在功能目录的 `execution` 中。

任务记录、活动检查、事件触发和超时隔离可在本地复查，无需真实模型或飞书实例。

```sh
node --import tsx --test test/project.test.ts test/project-runtime.test.ts test/project-codex.test.ts test/codex.test.ts test/codex-isolation.test.ts test/runtime.test.ts
npm run check
npm run build
npm test
```

上述检查使用临时 SQLite 目录和本地协议子进程。它们不代表真实飞书验收，也不证明现场首次 Codex 请求阻塞的内部原因。
