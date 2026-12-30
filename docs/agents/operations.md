# 使用 launchd 或 screen 启停本机 Agent Loop 与独立看板

本机常驻控制平面（纯无界面 API 服务，默认 `0.0.0.0:8787`）与独立看板前端服务（例如 `agent-loop-workbench` 监听 `8788`、`agent-loop-office` 监听 `8789`，各自反向代理 `/api/*` 至内核）分别作为独立进程管理，避免把前端静态资源耦合进内核或另起后台进程争用同一数据目录。前台调试前先停止正在运行的控制平面实例。

- 控制平面服务定义位于 `~/Library/LaunchAgents/com.local.agent-loop.run.plist`，标签为 `com.local.agent-loop.run`。在 SSH 或无 GUI 会话升级时，也支持通过分离式 `screen -dmS agent-loop` 运行（此时保持 launchd 处于卸载状态，避免双进程争用数据目录锁）。
- 独立看板服务分别对应独立仓库与独立 launchd 定义（例如 `com.local.agent-loop.workbench` 与 `com.local.agent-loop.office`），默认转发至 `http://127.0.0.1:8787`。

## 查看状态

```sh
launchctl print "gui/$(id -u)/com.local.agent-loop.run" | grep -E 'state =|pid =|last exit code ='
curl -sS http://127.0.0.1:8787/api/meta
```

核对控制平面运行 PID、`/api/meta` 返回 `mode: "api-only"` 与 `interactive: true`，并检查 `/api/snapshot?view=workbench` 中的执行服务心跳（心跳 PID 应与当前运行进程一致，时间持续更新）。历史退出码不能代替当前心跳。

## 修改配置后重启

使用 launchd 托管时，修改配置或代码后执行：

```sh
launchctl kickstart -k "gui/$(id -u)/com.local.agent-loop.run"
```

重启后检查状态和执行服务心跳，并确认已有任务保留原 Thread 和工程资源。使用原数据目录恢复，保留任务分支和 worktree。

## 停止与启动 launchd 服务

```sh
launchctl bootout "gui/$(id -u)/com.local.agent-loop.run"
launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/com.local.agent-loop.run.plist"
```

服务定义启用了 `KeepAlive`，单独结束执行进程会触发自动重启。计划停止 launchd 服务时使用 `bootout` 卸载任务。修改 plist 后，先确认旧 PID 已退出且服务已卸载，再重新执行 `bootstrap`。

## 查看日志

内核标准输出和错误输出追加到 `/Users/developer/IdeaProjects/agent-loop/data/logs/runtime.log`。启动事件 `started` 包含 `dashboard.url`、`dashboard.listenAddress`、`dashboard.networkUrls`、`dashboard.apiVersion` 和 `dashboard.mode`（`api-only`）。默认监听全部 IPv4 接口（`8787`），不提供登录或 token 鉴权。

```sh
tail -n 80 -f /Users/developer/IdeaProjects/agent-loop/data/logs/runtime.log
```

## 处理独立后台进程冲突

若日志反复出现 `已有 Agent Loop 进程使用此数据目录`，核对 launchd PID、screen 会话与执行服务心跳 PID。两者不一致时，可能仍有独立后台进程占用数据目录。

1. 使用 `bootout` 停止 launchd 的重试。
2. 核对心跳 PID 对应的启动命令和工作目录。
3. 向确认属于本项目的独立执行进程发送 `SIGTERM`，等待退出与 8787 端口释放。
4. 重新通过 launchd 或 screen 启动唯一实例，再核对状态、`/api/meta` 与心跳。

`data/runtime.pid` 可能在进程重启后过期，以当前进程和数据库中的 `runtime_state` 心跳为准。
