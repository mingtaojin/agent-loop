Status: ready-for-agent

# 04 飞书双端应急紧凑决策卡与可插拔通道适配器

参考规格：[../spec.md](../spec.md) 第 6 节  
前置依赖：`02-decision-manager-and-tools.md`

## 目标

复用仓库既有的飞书 CardKit 2.0、长连接回调、AES-GCM 签名与 `form_value` 表单解析能力，实现可独立开关的飞书决策通道适配器，支持下班手机一键处理并与本地收件箱双向互关。

## 涉及模块

- `src/adapters/feishu.ts`：
  - 新增 `sendDecisionCard` 与 `closeDecisionCard`（基于 CardKit 2.0 紧凑布局：标题、一句话摘要与推荐、本地详审直链、可选单行 `input` 意见框、`按推荐批准 / 打回` 或 `question` 选项按钮；闭卡时原地 `patch` 结果并 `delete` `card_actions`）。
  - 在 `card.action.trigger` 回调解析中支持 `agent_loop_decision` 加密令牌（与现有 `agent_loop_approval` 并存，互不干扰），读取 `form_value` 中的可选意见文本并校验操作者为项目所有者。
- `src/control/feishu-decision-channel.ts`（新增）：实现 `DecisionChannelAdapter`，受 `feishu.decisionCards.enabled` 开关控制，负责卡片下发、失败退避重试、以及收到 `resolved / superseded / cancelled` 扇出信号时自动闭卡。
- `src/ingress/feishu-ingress.ts`：将解析后的飞书决策卡片回调路由至 `DecisionManager.resolveDecision`（`channel: 'feishu_card'`），处理冲突/过期时向手机飞书返回清晰 toast 并同步闭卡。
- `src/control/status-surface-model.ts`：在既有 0-token 置顶状态卡的紧急区块中纳入开放决策中断数量与摘要。

## 验收标准

- 新增 `test/feishu-decision-cards.test.ts` 覆盖：
  1. 紧凑卡片构建与加密回调令牌校验（非法用户、篡改令牌、群不匹配一律拒收）；
  2. 手机点击卡片携带 `form_value` 意见提交后成功触发 `DecisionManager` 闭环并调用 `closeDecisionCard` 删除按钮；
  3. 决策在本机网页先完成后，飞书通道收到扇出通知自动置灰关闭原卡片；
  4. 手机点击已过期旧版本卡片时返回过期提示 toast 且不污染最新决策；
  5. 配置 `feishu.decisionCards.enabled = false` 时不再向飞书发决策卡，本地与其他入口照常运转。
- `npm run check && npm run build && npm test` 全绿。

## Comments

- 2026-12-15：已完成实现与验证（CardKit 2.0 紧凑决策卡、AES-GCM 回调签名与 `form_value.decision_note` 解析、`FeishuDecisionChannel` 可热开关适配器、`FeishuIngress` 路由与中文 toast、以及置顶状态卡不重复计数投影）；`npm run check && npm run build` 与 64 项定向测试全绿。
