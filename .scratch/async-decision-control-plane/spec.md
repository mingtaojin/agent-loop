# 异步决策控制面优化规格（Async Decision Control Plane）

关联架构决策：[ADR 0029](../../docs/adr/0029-async-decision-control-plane.md)  
关联领域术语：[GLOSSARY.md](../../GLOSSARY.md)

## 1. 目标与范围

将 `agent-loop` 的人机协作层从“飞书群平铺长文 + 本地只读看板”升级为面向多入口的**异步决策控制面**，在不破坏单进程控制平面单一写入源、星型拓扑与无环分层架构的前提下解决多任务刷屏、告警疲劳与橡皮图章问题，并为后续自研手机端 App 与其他入口预留零返工扩展边界。

### 明确纳入范围
1. **CQRS 命令通道与多入口鉴权边界**：单端口保留 `0.0.0.0:8787` 局域网免登录只读，本机回环通过可插拔 `ClientAuthGuard`（首期 `LoopbackCsrfGuard`）经窄接口 `CommandPort` 向 `ControlPlaneRuntime` 提交写命令；统一收口既有接单规则保存与预览接口。
2. **渠道无关的业务决策中断与多通道扇出**：新增 `decision_interrupts` 与 `decision_deliveries`（Schema v6），同任务最多 1 条开放业务待办，乐观锁单事务裁决并自动扇出关闭全部其余通道；同步解除底层原生审批对飞书 Open ID 的硬编码。
3. **工具层结构化分诊与硬门禁**：协调者 `project_action` 新增 `request_decision`、`cancel_decision` 与 `status.decisions`；新增显式取代守卫、未决待办归档守卫，以及协调者 `send_group_message` 1000 字硬上限。
4. **Trust as a Dial 持久化信任档位**：项目按任务类型配置默认档位（`bug -> auto`、`feature -> supervised`，群内交办与未识别类型默认 `supervised`），单条业务任务可随时升降档，与底层 `permissionMode` 解耦；`auto` 档默认保留一次轻量合并把关（支持项目开关显式关闭）。
5. **飞书双端应急紧凑卡与可插拔开关**：项目协调群保留 0-token 置顶状态卡与需求指挥入口；决策中断经既有 CardKit 2.0 长连接推送紧凑卡片（快捷按钮 + 可选单行 `form_value` 输入框 + 本地详审直链），完成后原地删按钮置灰；复杂多轮讨论沿用既有按需任务群；飞书决策推送做成独立可开关适配器。
6. **无损融合的 8787 界面升级**：默认首屏 100% 保留原有 6 类运行状态、协调者实时工具状态条、搜索/项目筛选、右侧「正在推进 / 空闲待命 / 已交付终止」泳道与实时输出日志抽屉；左侧「立即关注」原地升级为可操作 Attention Set，抽屉融合「决策拍板 + 实时输出日志 + 托管产物预览」，另提供可选「专注连批」模式。

### 明确不在本期范围
- 不开发手机端 App 本体与公网穿透/账号登录体系（仅在 API、鉴权守卫与多通道投影层完成架构预留）。
- 不新增飞书主群话题回复（`reply_in_thread`）出站协议。
- 不改变底层执行器星型拓扑与 Worker 禁止直连规则。

---

## 2. 数据模型与 SQLite Schema v6 增量

基于当前工作区 Schema v5（26 张 STRICT 表，`user_version = 5`）做原子增量演进至 `SCHEMA_VERSION = 6`（28 张 STRICT 表，支持 v5 -> v6 就地增量事务迁移，只读连接对 v5 安全降级为空决策视图）。

### 2.1 `business_tasks` 新增列
- `trust_level TEXT NOT NULL DEFAULT 'supervised' CHECK (trust_level IN ('auto', 'supervised', 'manual'))`
- `trust_source TEXT NOT NULL DEFAULT 'project_default' CHECK (trust_source IN ('project_default', 'manual_override'))`
- `trust_updated_at INTEGER`

### 2.2 新增表 `decision_interrupts`（完全渠道无关）
```sql
CREATE TABLE decision_interrupts (
  id                TEXT    PRIMARY KEY,
  project_id        TEXT    NOT NULL REFERENCES projects(id),
  business_task_id  TEXT    NOT NULL REFERENCES business_tasks(id),
  coordinator_id    TEXT    NOT NULL REFERENCES actors(id),
  kind              TEXT    NOT NULL CHECK (kind IN ('review', 'question')),
  review_stage      TEXT    CHECK (review_stage IS NULL OR review_stage IN ('plan', 'merge', 'scope', 'other')),
  title             TEXT    NOT NULL,
  summary           TEXT    NOT NULL,
  recommendation    TEXT    NOT NULL,
  options_json      TEXT    NOT NULL DEFAULT '[]',
  artifacts_json    TEXT    NOT NULL DEFAULT '[]',
  request_id        TEXT    NOT NULL,
  version           INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  status            TEXT    NOT NULL CHECK (status IN ('open', 'resolved', 'superseded', 'cancelled')),
  superseded_by_id  TEXT    REFERENCES decision_interrupts(id),
  resolution_action TEXT    CHECK (resolution_action IS NULL OR resolution_action IN ('approve', 'approve_with_edits', 'reject', 'answer')),
  resolution_option TEXT,
  resolution_note   TEXT,
  resolved_channel  TEXT,
  resolved_actor    TEXT,
  resolved_ref      TEXT,
  resolved_at       INTEGER,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL,
  UNIQUE (project_id, coordinator_id, request_id)
) STRICT;

-- 硬约束：单条业务任务同一时刻最多 1 条开放业务决策中断
CREATE UNIQUE INDEX idx_decision_interrupts_one_open_per_task
  ON decision_interrupts (business_task_id)
  WHERE status = 'open';

CREATE INDEX idx_decision_interrupts_project_status
  ON decision_interrupts (project_id, status, updated_at DESC);
```

### 2.3 新增表 `decision_deliveries`（多通道外推投影与扇出闭单账本）
```sql
CREATE TABLE decision_deliveries (
  decision_id          TEXT    NOT NULL REFERENCES decision_interrupts(id),
  channel              TEXT    NOT NULL, -- 如 'feishu_card'，未来可扩展 'mobile_push'
  target_key           TEXT    NOT NULL, -- 如 'chat:<chatId>:gen:<groupGeneration>'
  external_card_id     TEXT,
  external_message_id  TEXT,
  sequence             INTEGER NOT NULL DEFAULT 0 CHECK (sequence >= 0),
  state                TEXT    NOT NULL CHECK (state IN ('pending', 'sent', 'closing', 'closed', 'failed')),
  consecutive_failures INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0),
  next_retry_at        INTEGER,
  last_error           TEXT,
  updated_at           INTEGER NOT NULL,
  PRIMARY KEY (decision_id, channel, target_key)
) STRICT;
```

---

## 3. 配置模型增量（`src/config.ts`）

在项目级配置 `ProjectConfig` 下增加热加载友好的可选字段（缺省值保证旧 `config.json` 零改动启动）：
```ts
trust: {
  byTaskType: { bug: 'auto', feature: 'supervised' },
  manualDefault: 'supervised',
  fallback: 'supervised',
  autoMergeReview: true, // true: auto 档全绿后出极简合并把关卡；false: 允许免审自动合入
}
```
在 `feishu` 配置下增加独立通道开关：
```ts
feishu: {
  decisionCards: {
    enabled: true, // 默认开启以满足下班手机双端应急；未来自研 App 上线后可一键置 false
  }
}
```

---

## 4. 控制平面核心契约与无环边界

### 4.1 依赖方向（严格保持 DAG 无环）
- 新增 `src/ports.ts` 抽象：`CommandPort`（仅声明命令入参与回执，不引用 `src/control/*`）和 `DecisionChannelAdapter`（可插拔外部通道接口）。
- `src/dashboard/*` 仅依赖 `src/domain.ts`、`src/ports.ts` 与只读存储视图，通过构造函数注入 `CommandPort` 与 `ClientAuthGuard`，**禁止 import `src/control/*` 或 `src/ingress/*`**。
- `src/cli.ts` 装配 `ControlPlaneRuntime`、`CommandPort` 实现体与 `startDashboard(...)`。

### 4.2 协调者工具面增量（`src/tools.ts` + `src/control/project-commands.ts`）
维持顶层 3 工具（`project_action`、`send_agent_message`、`send_group_message`），在协调者 `project_action` 内扩展：
1. `request_decision`：
   - 参数：`requestId`、`businessTaskId`、`kind ('review' | 'question')`、`reviewStage?`、`title`、`summary`、`recommendation`、`options?`、`artifacts?`、`replaceExisting?: boolean`。
   - 守卫：目标业务任务必须为 `active`；若已存在 `open` 待办且 `replaceExisting !== true`，拒绝报错；若 `replaceExisting === true`，同事务将旧待办标为 `superseded`（关联 `superseded_by_id`）、插入新待办、标记旧通道投影进入 `closing` 并触发扇出闭卡。
2. `cancel_decision`：
   - 参数：`requestId`、`decisionId`、`reason`。
   - 守卫：仅允许取消 `open` 态待办，同事务置 `cancelled` 并扇出关闭外部通道卡片。
3. `status` 新增 `section: 'decisions'`，并在 `business_tasks` 查询返回当前有效 `trustLevel`、`trustSource` 与 `openDecisionId`。
4. `set_business_task_lifecycle` 归档守卫：目标转为 `historical` 时若仍存在 `open` 的业务决策中断，直接拒绝并提示先闭环或取消待办。
5. `send_group_message` 协调者硬字数护栏：默认上限 `1000` 字符（可通过配置测试覆盖）；超长时直接拒绝并返回明确提示（引导长文写托管产物文件并调用 `request_decision`）。

### 4.3 统一多端决策提交与扇出（`DecisionManager`）
- 入口统一签名为 `resolveDecision(input: DecisionSubmission)`：含 `decisionId`、`expectedVersion`、`action`、`optionId?`、`note?`、`channel`、`actorIdentity`、`channelRef?`、`idempotencyKey`。
- 单事务原子执行：
  1. 校验 `id === decisionId AND version === expectedVersion AND status === 'open'`（不满足时区分返回 `already_resolved` 或 `stale_version` 错误，绝不覆盖）。
  2. 更新 `decision_interrupts` 状态为 `resolved` 并记录决定详情与来源通道。
  3. 写入一条强结构化 provenance（`kind: 'decision_resolution'`）到项目协调者 `actor_mailbox`，附带 `businessTaskId / decisionId / action / option / note / channel`，自动唤醒协调者。
  4. 将该待办在 `decision_deliveries` 中的所有活跃外部通道标为 `closing`；事务提交后触发异步扇出闭卡（CardKit 2.0 删按钮置灰、SSE 推送 `decision_updated`、置顶状态卡调度刷新）。

### 4.4 原生审批解除飞书硬编码（`InterruptManager`）
- `ApprovalAction` 与 `InterruptManager.approve` 接受通用操作者来源（`channel: 'feishu_card' | 'local_web' | 'mobile_app'` + 经边界鉴权的 `operatorId`），不再写死只能由飞书卡片进入；本地或未来 App 批准后走同一 `approval_actions` 队列与连接纪元栅栏，并在确认/拒绝后同步更新关闭飞书任务群卡片。

---

## 5. HTTP 命令协议与可插拔鉴权守卫

在 `src/dashboard/server.ts` 暴露版本化 API（网页与未来手机 App 共用）：
- **读接口（局域网只读允许，无写副作用）**：
  - `GET /api/v1/inbox`（返回统一 Attention Set 聚合：业务决策中断 + 原生审批 + 业务任务信任档位）
  - `GET /api/v1/decisions/:id`
  - 既有 `/api/snapshot`、`/api/projects`、`/api/tasks/:id`、`/api/artifacts`、`/api/events`（SSE 新增 `decision_updated` / `trust_updated` 事件类型）
- **写接口（强制通过 `ClientAuthGuard`）**：
  - `POST /api/v1/decisions/:id/resolve`
  - `POST /api/v1/approvals/:id/resolve`
  - `PATCH /api/v1/business-tasks/:id/trust`
  - 统一收口 `PUT /api/intake-rules` 与补齐 `POST /api/intake-rules/preview` 门禁
- **首期 `LoopbackCsrfGuard` 规则**：
  - `isLoopbackRemoteAddress` + `isLoopbackHostHeader`
  - `Sec-Fetch-Site` 为 `same-origin` 或 `none`
  - 请求头 `X-AgentLoop-Token` 匹配进程启动生成的 32 字节随机内存令牌（仅在对本机回环请求渲染 HTML 或调用本机专用引导元数据时下发，绝不向非回环 IP 泄露）
  - 远端请求一律返回 `403` 且前端隐藏所有写控件。

---

## 6. 飞书双端紧凑卡协议（`FeishuDecisionChannel`）

- 复用 `src/adapters/feishu.ts` 既有 CardKit 2.0 与 AES-GCM 防伪加密签名机制，新增签名载荷前缀 `agent_loop_decision`（绑定 `decisionId + expectedVersion + chatId + ownerId + action`）。
- 紧凑卡内容限制：标题 + 一句话摘要 + 推荐方案 + 本地直链（不含千字正文），底部嵌入 CardKit 2.0 表单（可选单行 `input` 意见框 + `按推荐批准 / 打回` 或 `question` 预设选项按钮）。
- 回调进入 `FeishuIngress -> CommandPort.resolveDecision`：
  - 成功：立即通过 CardKit 2.0 `cardElement.patch` + `cardElement.delete('card_actions')` 原地置灰并删除按钮；
  - 冲突/过期：弹出飞书 toast 提示“该待办已处理或已更新至新版”，并触发卡片状态同步闭卡。
- 服务启动对账（`Reconciler`）：自动补发 `pending` 卡片、补关残留 `closing` 卡片，避免重启导致飞书卡悬空。

---

## 7. 本地 8787 界面无损融合规范

1. **默认首屏（全景运行态势）**：100% 保留截图中的全部运行状态元素（顶部项目协调者实时工具状态条、6 枚 KPI 筛选胶囊、搜索与项目过滤、右侧「正在推进」「空闲待命」「已交付/终止」泳道）。
2. **左栏原地升级**：左侧「立即关注 · 人工介入 & 执行失败」直接呈现 Attention Set（业务方案拍板、合并把关、业务追问、底层原生审批与执行失败），本机模式支持卡片上快捷按推荐处理，局域网只读模式自动降级为纯展示。
3. **统一滑出抽屉**：点击任何任务仍打开右侧 `inspector-drawer`；存在待办时默认落在新标签「决策拍板」（含推荐方案、选项单选、单任务信任档位拨盘、托管产物 chips 直接唤起既有 `artifact-sheet` 预览、以及底部动作条），旁边紧邻原有的「实时输出日志 / 历史 / 诊断」标签页，零页面跳转。
4. **可选专注连批视图**：顶部提供「全景态势（默认） / 专注连批」双态切换，积压多条待办时可一键屏蔽右侧运行噪声逐条连续消项。

---

## 8. 验收标准与分阶段交付顺序

按 6 个独立可验证的实施单元顺序落地（见 `issues/01` 至 `issues/06`），每个单元以 `npm run check && npm run build && npm test` 绿色通过后方可进入下一单元：
1. `01-schema-v6-and-decision-domain.md`
2. `02-decision-manager-and-tools.md`
3. `03-command-port-and-auth-boundary.md`
4. `04-feishu-dual-end-compact-cards.md`
5. `05-dashboard-inbox-fusion-ui.md`
6. `06-prompts-triage-and-e2e-verification.md`
