# Agent Loop

Agent Loop 是一个极简持久代理控制平面（Durable Agent Control Plane）。每个项目拥有一个常驻项目协调者和按需派发的多个 Worker，平时在项目协调群与用户交互，Worker 触发高风险工具权限审批或需要直接追问时统一通过 Agent Loop 工作台处理，并由系统在项目协调群发出简洁提醒。系统通过防腐层统一适配 Codex 与 AGY 两种底层执行代理。

架构分层与 25 表关系型存储详见[架构说明](docs/architecture.md)与 [ADR 0028](docs/adr/0028-actor-control-plane-and-relational-storage.md)。

## 准备环境与配置

需要 Node.js 24 或更高版本、Git，以及至少一种可用的底层执行器（Codex CLI 或 AGY CLI）。

```sh
npm install
cp config/example.json config.json
```

编辑 `config.json`：

- `projects`：显式列出托管项目，每项指定 `id`、`name`、`directory`、可选的 `repositories`（含仓库名与 `criteria`）、可选的 `instructions`（项目共享背景说明，同时注入该项目协调者与所有 Worker）以及可选的 `coordinatorPromptPath`（项目协调者叠加层提示词文件路径，仅以追加方式注入该项目协调者，不泄漏给 Worker，且冲突时以全局基座为准）。本地项目可设置 `repositories: []`，无需 GitHub token。
- `feishu.userOpenId`：改为当前飞书应用下的所有者 Open ID。
- `execution.coordinator`：为项目协调者配置一套完整执行参数（`backend`、`model`、`reasoningEffort`）。
- `execution.worker`：列出允许派发给 Worker 的完整执行参数组合。Worker 创建后保留自身选定的执行身份，后续修改允许列表不影响已有 Worker，变更需通过显式执行迁移完成。
- `execution.backends`：配置 `codex` 与可选 `agy` 后端连接参数（`agy.permissionMode` 默认为 `default`，需经中断审批卡片确认高风险权限，避免默认放行）。
- `engineering.coordinatorPromptPath` 与可选的 `engineering.skillPath`：配置全项目共享的协调者全局基座提示词文件路径（默认内置 `prompts/coordinator.md`）及技能路径。全局基座与各项目 `coordinatorPromptPath` 均支持免重启热更新、Last-Known-Good 兜底与按项目故障隔离，并按「工具定义 → 全局基座提示词 → 项目协调者叠加层 → 项目共享背景与动态运行环境」固定顺序装配。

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

- `doctor`：检查配置文件、项目目录、角色提示词和必要环境变量是否存在，并输出全局基座与每个项目协调者的有效装配来源与哈希，不访问远端服务。
- `collect`：按项目仓库配置拉取 GitHub Issue 与评论，建立项目协调者并写入信箱，不自动派发 Worker。
- `status`：以只读方式输出当前持久代理、输入输出、待决审批卡片、每个协调者的有效提示词装配来源/哈希/待刷新状态以及诊断记录。
- `run`：取得数据目录排他锁，启动常驻控制平面、飞书长连接、对账循环以及纯无界面 HTTP/SSE 控制面 API（不内嵌网页界面）。
- `migrate-execution`：停服释放目录锁后，将暂停或离线失败的协调者或 Worker 显式迁移到目标执行配置。
- `pause` / `resume`：停服释放目录锁后，显式暂停指定代理或恢复已暂停/失败的代理以便重启后继续对账。
- `retry-attachment`：停服释放目录锁后，将某条下载失败的信箱附件重新置为待下载重试状态。
- `release-uncertain`：停服释放目录锁后，显式将某代理处于 `uncertain` 或 `delivering` 的阻塞信箱项标为 `dropped` 并恢复被暂存的后续输入。

本机常驻服务若由 `launchd` 托管，前台调试 `run` 之前请先停止常驻服务。

## 工作流与交互边界

- **星型拓扑**：用户在项目协调群提出需求或补充附件，GitHub Issue 与评论也直接进入协调者信箱。协调者评估后按需派发 Worker。Worker 之间不直连，协作消息统一经过协调者。
- **项目群 + 工作台审批**：仅项目协调者拥有飞书项目群，Worker 不再创建或使用独立的飞书任务群（见 [ADR 0030](docs/adr/0030-retire-worker-task-groups.md)）。Worker 触发原生工具审批或权限确认时，控制平面在工作台登记审批卡片，并在项目协调群发送简洁文字提醒；用户可在工作台查看轨迹、直接追问或批准/拒绝请求。
- **角色裁剪工具面**：项目协调者暴露 `project_action`（9 个动作，无 `open_group`）、`send_agent_message` 与 `send_group_message`；Worker 仅暴露 `project_action`（`status`、`record`、`schedule_reminder`、`cancel_reminder`）与 `send_agent_message`，按调用方角色在适配层与控制平面硬校验。普通聊天消息不会审批高风险工具权限。
- **定时自我唤醒**：代理可自行安排或取消未来提醒，到期后写入自身信箱唤醒执行。
- **任务结束与继续**：协调者可显式标记 Worker 交付或终止（轻量持久化账本，不删除文件）。后续收到新输入时，Worker 自动在原上下文重新打开继续工作。

## 控制平面 API 与独立看板

控制平面以纯无界面 HTTP/SSE API（`api-only`）随 `run` 自动启停，默认监听 `0.0.0.0:8787`，不再内嵌 HTML/CSS/JS 静态资源。多个独立看板工程（例如 `agent-loop-workbench` 与 `agent-loop-office`）通过 [控制平面 API 契约](docs/api/control-plane-api.md) 并行接入同一个运行中的内核，支持同源反向代理或配置可热更新的 `dashboard.allowedOrigins` 跨域白名单访问。服务元信息与能力协商通过 `GET /api/meta` 获取，默认不提供登录或令牌鉴权。

## 存储与升级注意

控制平面使用 25 张 STRICT 表 SQLite v4 数据库（`PRAGMA user_version = 4`），不再提供旧版数据库自动迁移，也不再兼容已废弃配置项：

- 从旧版本升级前，先备份并重建空 `dataDir`，启动时将自动初始化 v4 库；若检测到旧版库、缺失表或残留 `meta` 表，进程将立即报错退出并释放目录锁。
- 请从本地 `config.json` 中移除已删除的旧字段：顶层 `repositories`、`feishu.progress`、`engineering.promptPath`、`engineering.projectRoot`，以及非标准仓库过滤项。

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

自动化测试覆盖 v4 关系型约束、双底座契约、信箱与发件箱栅栏、人工中断卡片、跨底座迁移、只读看板和 CLI 生命周期。
