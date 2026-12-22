# Agent Loop

Agent Loop 是一个极简持久代理控制平面（Durable Agent Control Plane）。每个项目拥有一个常驻项目协调者和按需派发的多个 Worker，平时在项目协调群与用户交互，需要直接沟通或审批高风险工具权限时按需打开任务群并发送中断审批卡片。系统通过防腐层统一适配 Codex 与 AGY 两种底层执行代理。

架构分层与 28 表关系型存储详见[架构说明](docs/architecture.md)、[ADR 0028](docs/adr/0028-actor-control-plane-and-relational-storage.md) 与 [ADR 0029](docs/adr/0029-async-decision-control-plane.md)。

## 准备环境与配置

需要 Node.js 24 或更高版本、Git，以及至少一种可用的底层执行器（Codex CLI 或 AGY CLI）。

```sh
npm install
cp config/example.json config.json
```

编辑 `config.json`：

- `projects`：显式列出托管项目，每项指定 `id`、`name`、`directory`、可选 `repositories`（含仓库名与 `criteria`）及可选 `trust` 信任策略（默认 `byTaskType: { bug: "auto", feature: "supervised" }`、`manualDefault: "supervised"`、`fallback: "supervised"`、`autoMergeReview: true`）。本地项目可设置 `repositories: []`，无需 GitHub token。
- `feishu.userOpenId`：改为当前飞书应用下的所有者 Open ID。
- `feishu.decisionCards`：可选配置 `enabled`（默认 `true`），控制是否在项目协调群推送 CardKit 2.0 紧凑决策卡。
- `feishu.statusSurface`：可选配置项目协调群 0-token 置顶状态卡（默认开启并置顶，支持防抖与节流参数）。
- `execution.coordinator`：为项目协调者配置一套完整执行参数（`backend`、`model`、`reasoningEffort`）。
- `execution.worker`：列出允许派发给 Worker 的完整执行参数组合。Worker 创建后保留自身选定的执行身份，后续修改允许列表不影响已有 Worker，变更需通过显式执行迁移完成。
- `execution.backends`：配置 `codex` 与可选 `agy` 后端连接参数（`agy.permissionMode` 默认为 `default`，需经中断审批卡片确认高风险权限，避免默认放行）。
- `engineering.coordinatorPromptPath` 与可选的 `engineering.skillPath`：配置协调者提示词文件路径及技能路径。

凭证仅通过环境变量提供，默认变量名为 `GITHUB_TOKEN`、`FEISHU_APP_ID`、`FEISHU_APP_SECRET`。程序自动加载当前目录的 `.env`（已有进程环境变量优先），也可通过 `--env-file` 指定其他文件。不要将真实密钥写入 JSON 或提示词文件。

## 飞书接入

在飞书应用中启用机器人、长连接、消息接收与交互卡片回调，授权群创建、群信息、消息收发、历史读取与资源下载权限。可使用以下命令通过私聊口令绑定所有者：

```sh
npm run pair:feishu -- --config config.json
```

## 检查与运行

```sh
npm run build
npm start -- doctor --config config.json
npm start -- collect --config config.json
npm start -- status --config config.json
npm start -- run --config config.json
npm start -- migrate-execution --config config.json --task-id <id> --backend <codex|agy> --model <model> --effort <effort>
npm start -- pause --config config.json --task-id <id>
npm start -- resume --config config.json --task-id <id>
npm start -- retry-attachment --config config.json --task-id <id> --input-id <inputId>
npm start -- release-uncertain --config config.json --task-id <id> [--reason <text>]
```

- `doctor`：检查配置文件、项目目录、角色提示词和必要环境变量是否存在，不访问远端服务。
- `collect`：按项目仓库配置拉取 GitHub Issue 与评论，建立项目协调者并写入信箱，不自动派发 Worker。
- `status`：以只读方式输出当前持久代理、输入输出、待决审批卡片和诊断记录。
- `run`：取得数据目录排他锁，启动常驻控制平面、飞书长连接、对账循环以及本机决策收件箱与局域网只读看板。
- `migrate-execution`：停服释放目录锁后，将暂停或离线失败的协调者或 Worker 显式迁移到目标执行配置。
- `pause` / `resume`：停服释放目录锁后，显式暂停指定代理或恢复已暂停/失败的代理以便重启后继续对账。
- `retry-attachment`：停服释放目录锁后，将某条下载失败的信箱附件重新置为待下载重试状态。
- `release-uncertain`：停服释放目录锁后，显式将某代理处于 `uncertain` 或 `delivering` 的阻塞信箱项标为 `dropped` 并恢复被暂存的后续输入。

本机常驻服务若由 `launchd` 托管，前台调试 `run` 之前请先停止常驻服务。

## 工作流与交互边界

- **星型拓扑**：用户在项目协调群提出需求或补充附件，GitHub Issue 与评论也直接进入协调者信箱。协调者评估后按需派发 Worker。Worker 之间不直连，协作消息统一经过协调者，详尽报告与日志写入托管产物文件并通过路径汇报。
- **Notify / Question / Review 三级分诊**：常规过程进展（Notify）只记入项目记录和看板，不在项目协调群刷屏；方案评审（`plan`）、合并把关（`merge`）、范围变更（`scope`）与业务追问（`question`）统一通过 `project_action(request_decision)` 发出持久决策中断。项目协调者 `send_group_message` 限制为回复群内即时提问与极简高信号通知（硬上限 1000 字符）。
- **持久化信任档位（Trust as a Dial）**：每条业务任务在派单时按项目 `trust` 策略持久化初始 `trustLevel`（`auto` / `supervised` / `manual`），并可在看板随时升降档。`auto` 档缺陷静默推进并在全绿后按 `autoMergeReview` 出轻量合并把关；`supervised` 在改码前和合并前把关；`manual` 按里程碑逐步确认。信任档位与底层 `permissionMode` 工具权限完全解耦。
- **双端决策卡片与按需任务群**：项目协调群保留 0-token 置顶状态卡与紧凑决策卡（支持下班手机一键按推荐批准、附加单行意见或打回），任一端处理后自动扇出关闭其余端卡片；多轮复杂讨论或底层原生高风险工具审批按需打开 Worker 任务群，原生审批同样支持在本机决策收件箱与飞书任务群卡片间互关。
- **最小三工具面**：框架只暴露 `project_action`、`send_agent_message` 与 `send_group_message`，按调用方角色在控制平面硬校验。普通聊天消息不会审批高风险工具权限。
- **定时自我唤醒**：代理可自行安排或取消未来提醒，到期后写入自身信箱唤醒执行。
- **任务结束与继续**：协调者可显式标记 Worker 交付或终止（轻量持久化账本，不删除文件）。存在未决 `open` 决策中断时禁止归档业务任务；后续收到新输入时，Worker 自动在原上下文重新打开继续工作。

## 本地看板与决策收件箱

看板随 `run` 自动启停，默认监听 `0.0.0.0:8787`，遵循 CQRS 与鉴权隔离边界：

- **局域网只读观测**：非本机回环地址访问始终免登录只读，网页自动隐藏所有写控件，对 `/api/v1/decisions/:id/resolve`、`/api/v1/approvals/:id/resolve`、`/api/v1/business-tasks/:id/trust` 与 `/api/intake-rules*` 等写接口一律返回 `403`。
- **本机决策收件箱**：本机回环（`127.0.0.1` / `localhost` / `[::1]`）通过 `LoopbackCsrfGuard`（同源 + `Sec-Fetch-Site` + 进程内存随机 `X-AgentLoop-Token`）经 `CommandPort` 提交操作。首页在保留全部运行态势、状态胶囊、泳道与实时输出流的前提下，将左栏升级为待处理集合（Attention Set），点击待办可直接在抽屉完成决策拍板、原生审批、单任务信任档位切换与托管产物只读预览，并支持「专注连批」模式。

## 存储与升级注意

控制平面使用 28 张 STRICT 表 SQLite v6 数据库（`PRAGMA user_version = 6`）：

- **自动就地升级**：从 Schema v4（25 表）或 v5（26 表）启动可写实例时，控制平面会在单一事务内自动原子升级至 v6（补充 `project_status_surfaces`、`decision_interrupts`、`decision_deliveries`、`business_tasks` 信任档位列及 `decision_resolution` 信箱约束）并保留全部既有任务与消息记录。
- **Fail-fast 守卫与配置兼容性**：若检测到低于 v4 或高于 v6 的版本、缺失表或残留 `meta` 表，进程仍立即报错退出并释放目录锁。新增 `projects[].trust`、`feishu.decisionCards` 与 `feishu.statusSurface` 均提供向后兼容默认值；请确保本地 `config.json` 已移除 v4 前废弃的顶层 `repositories`、`feishu.progress`、`engineering.promptPath`、`engineering.projectRoot` 等旧字段。

## 故障恢复与运维控制

- 服务重启后自动核对群状态、线程绑定与未确认输入，不会为同一代理创建第二个执行者。
- 消息投递若因断连进入 `uncertain` 状态，会阻断后续输入等待远端对账；若远端无法确认且确需人工跳过，停服后执行 `npm start -- release-uncertain --config config.json --task-id <id> [--reason <text>]` 即可原子解除障碍并恢复后续输入（嵌入式运行时也可调用 `control(actorId, 'release_uncertain')`）。
- 暂停态的协调者与 Worker 均支持通过显式执行迁移切换到新的允许配置（包括 Codex 与 AGY 跨底座迁移），旧线程归档留痕。

## 验证

```sh
npm run check
npm run build
npm test
```

自动化测试覆盖 v6 关系型约束与迁移、异步决策闭环与双端紧凑卡片、CQRS 命令通道与回环鉴权、双底座契约、信箱与发件箱栅栏、原生中断卡片、跨底座迁移和 CLI 生命周期。
