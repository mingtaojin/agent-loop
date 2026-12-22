Status: ready-for-agent

# 06 提示词三级分诊落地、文档对齐与全链路验收

参考规格：[../spec.md](../spec.md) 第 1、4、8 节  
前置依赖：`01` 至 `05` 全部完成

## 目标

完成协调者与 Worker 提示词升级以贯通 Notify / Question / Review 三级分诊与 `auto / supervised / manual` 信任档位，补齐端到端集成测试，并同步更新仓库文档消除文档与代码漂移。

## 涉及模块

- `prompts/coordinator.md` 与 `src/control/project-commands.ts`（`instructions()`）：
  - 明确 Notify / Question / Review 分流规则：常规进展静默写记录不发群；需要拍板或回答必须调用 `project_action(request_decision)`，长文落盘托管产物后挂载路径；方案更新显式 `replaceExisting: true`。
  - 明确 `auto / supervised / manual` 三档行为约束与 `autoMergeReview` 合并把关规则；尊重群内直接口头授权不制造多余二次确认。
  - 明确 `send_group_message` 仅用于回复群内用户即时提问与高信号极简通知（严守 1000 字上限）。
- `prompts/worker.md`：明确调查方案与验证证据优先写入托管产物文件并在汇报路径给协调者，方便直接挂载到决策收件箱抽屉预览。
- `docs/architecture.md` 与 `README.md`：更新架构分层图、28 表 SQLite v6 说明、命令通道与双端应急决策收件箱说明，消除原有“纯只读看板 / v4 冻结”文档滞后。
- `test/async-decision-e2e.test.ts`（新增）：全链路集成测试覆盖：
  1. 3 条并发任务（`auto` 缺陷静默修复 + 合并把关、`supervised` Feature 方案拍板 + 取代改版、底层原生审批）的完整闭环；
  2. 本地 8787 拍板后飞书卡片自动闭卡 + 手机飞书带意见拍板后本地 SSE 消项并唤醒协调者；
  3. 停服重启后未决待办、`closing` 补偿闭卡与乐观锁版本栅栏保持一致；
  4. 局域网无凭据请求写接口全部 403 拦截。

## 验收标准

- `npm run check && npm run build && npm test` 全量通过。
- 本机实机联调验收通过（验证项目协调群置顶卡 + 紧凑决策卡 + 本机 8787 无损融合运行态势与拍板抽屉 + 下班手机飞书回调双向关闭）。

## Comments

- 2026-12-15：已完成实现与验证（升级 `prompts/coordinator.md`、`prompts/worker.md` 与 `instructions()`，更新 `docs/architecture.md` 与 `README.md`，新增 `test/async-decision-e2e.test.ts` 全链路端到端集成测试）；全仓总验收通过（`npm run check`、`npm run build` 与 `npx tsx --test --test-concurrency=4 test/*.test.ts` 实测 655 项中 651 通过、0 失败、4 项既有跳过）。
