# Windows 运行与增强能力说明

本项目以 Mac 端最新 v4 纯 Actor 控制平面为主干，同时保留并原生整合了 Windows 端最关键的 4 项运行与安全增强能力：

1. **无黑窗后台运行、系统托盘与桌面快捷方式**：所有子进程启动强制隐藏控制台窗口，停服/超时通过进程树终止防止孤儿进程残留；配套零依赖系统托盘常驻壳（`scripts/windows_tray.py`、`scripts/windows_service.py`）与桌面/开始菜单快捷方式安装器（`scripts/windows_shortcuts.py`），双击桌面图标即可无黑窗拉起后台服务并自动打开只读监控看板，开始菜单附带“停止”快捷方式可一键连带退出托盘与后台，开机自启自动静默驻留托盘（`--silent`），日志写入 `<dataDir>/logs/agent-loop.log`。
2. **子进程凭据硬剥离与诊断脱敏**：启动底层 AGY / Codex 子进程前自动剥离 `FEISHU_*`、`GITHUB_*`、`GH_*`、`*_TOKEN`、`*_SECRET`、`*_API_KEY` 等敏感环境变量；落盘诊断记录自动脱敏常见令牌与内嵌密码。
3. **上游静默配额耗尽精准识别**：AGY 适配层在回合结束时自动识别“表面正常结束但正文夹带配额耗尽/限流提示”的假成功场景，直接转为明确失败与告警状态，不再静默吞掉。
4. **本机 3 路并发资源排队锁**：内置零外部依赖 SQLite 原子排队锁（`npm run lease`），用于强约束本机实机/桌面应用实例最多同时运行 3 路，支持预留手工调试槽位、FIFO 排队、心跳续期与过期租约自动回收。

## 快速开始

1. 准备 Node.js 24+、Git 与已登录的本机 AGY CLI。
2. 复制配置模板并填写你的项目目录与飞书所有者标识（真实密钥仅放在本机 `.env` 中，勿提交仓库）：
   ```powershell
   Copy-Item config\windows-agy.example.json config.json
   ```
3. 安装依赖、编译并自检：
   ```powershell
   npm ci
   npm run build
   npm start -- doctor --config config.json
   ```
4. 安装桌面与开始菜单快捷方式（与旧版 AgentLoop 同款体验，双击桌面图标即可启动并打开监控看板）：
   ```powershell
   npm run win:shortcut
   ```
   或直接通过命令行启停与查看状态：
   ```powershell
   # 启动后台服务并自动打开监控看板
   npm run win:up -- --open

   # 启动无黑窗托盘常驻服务（双击图标等效）
   npm run win:tray

   # 查看后台与托盘状态
   npm run win:status

   # 优雅停止托盘与后台服务
   npm run win:down

   # 查询或开关开机自动启动（静默驻留托盘）
   npm run win:autostart -- --state enable
   ```

## 本机 3 路并发资源锁用法

```powershell
# 查看当前槽位占用（默认总容量 3 路）
npm run lease -- status --pool windows-desktop-app

# 申请 1 个槽位（满 3 路时自动 FIFO 排队最多等 120 秒）
npm run lease -- acquire --owner worker-issue-651 --pool windows-desktop-app --wait-sec 120

# 任务结束释放槽位
npm run lease -- release --lease-id <leaseId>
```

## 批量 Issue 链接整理小工具

```powershell
Get-Clipboard | npm run parse:issues -- --repo owner/repo
```
