Status: ready-for-agent

# 05 本地 8787 运行态势与决策收件箱无损融合界面

参考规格：[../spec.md](../spec.md) 第 7 节  
交互参考：已确认的高保真融合版原型  
前置依赖：`03-command-port-and-auth-boundary.md`

## 目标

在不删减任何既有运行态势状态与日志观测能力的前提下，将本地 `8787` 看板原地升级为融合型异步决策工作台，同时在局域网只读访问下自动降级为纯展示。

## 涉及模块

- `src/dashboard/page.ts`：更新顶部权限胶囊（本机可写 vs 局域网只读）与「全景态势（默认） / 专注连批」模式切换按钮；完整保留项目协调者实时工具状态条、6 枚 KPI 状态胶囊、搜索框、项目筛选、`inspector-drawer` 与 `artifact-sheet`。
- `src/dashboard/ui-script.ts` 与 `src/dashboard/ui-styles.ts`：
  - **左栏原地升级**：`#lane-urgent` 直接渲染业务决策中断（方案拍板 / 合并把关 / 业务追问）、底层原生审批与执行失败卡片；本机模式提供快捷操作与展开详审入口，局域网只读模式隐藏写控件。
  - **右栏无损保留**：完整保留「正在推进 · 活跃执行中」「空闲待命 · 等待输入 / 定时唤醒 / 待归档」「已交付 / 终止」全部泳道与计数，在业务任务行上增加紧凑的信任档位胶囊。
  - **统一详情抽屉融合**：在 `inspector-drawer` 顶置「决策拍板」与「实时输出日志 / 历史 / 诊断」标签页；支持单任务 `auto / supervised / manual` 信任拨盘即时切换、选项单选、批注微调输入、点击挂载产物无缝滑出既有 `artifact-sheet` 预览，以及底层原生审批一键批准/拒绝；所有写请求携带内存 CSRF Token 并优雅处理 `409` 过期版本冲突提示。
  - **可选专注连批视图**：提供屏蔽右侧运行噪声的左右分栏连批模式与 Inbox Zero 提示态。
  - **SSE 实时联动**：监听 `decision_updated` 与 `trust_updated` 事件，实现手机飞书端批完后本地网页毫秒级消项与计数刷新。

## 验收标准

- 更新与新增 `test/dashboard-view-model.test.ts`、`test/dashboard-presentation.test.ts` 与前端行为测试覆盖：
  1. 全部 6 类运行状态与右侧 3 个泳道数据映射无回归；
  2. 局域网只读模式下不渲染拍板、审批与信任档位修改控件；
  3. 决策提交触发乐观锁冲突（409）时弹出明确过期刷新提示并自动拉取最新快照；
  4. 本机实机启动 `agent-loop` 后在浏览器实测确认布局对齐、产物抽屉、快捷拍板和跨飞书端实时同步消项均正常。
- `npm run check && npm run build && npm test` 全绿。

## Comments

- 2026-12-15：已完成实现与验证（完整保留原有 6 类运行状态与右侧泳道、左栏原地升级 Attention Set、统一抽屉融合决策拍板/信任拨盘/产物预览/实时日志、专注连批模式、深链 `#decision=`、全局 SSE `control` 实时同步、以及既有接单规则补齐本机 `X-AgentLoop-Token`）；`npm run check && npm run build` 与 37 项看板测试全绿。
