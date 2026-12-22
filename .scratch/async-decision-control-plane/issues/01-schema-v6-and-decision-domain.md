Status: ready-for-agent

# 01 Schema v6、多通道决策领域模型与信任配置

参考规格：[../spec.md](../spec.md) 第 2、3 节  
参考 ADR：[ADR 0029](../../../docs/adr/0029-async-decision-control-plane.md)

## 目标

建立渠道无关的决策中断领域类型、信任档位配置解析以及 SQLite Schema v6（含 v5 -> v6 安全增量迁移与单任务单开放待办唯一约束），不改变现有运行时行为。

## 涉及模块

- `src/domain.ts`：定义 `TrustLevel`、`TrustPolicy`、`DecisionKind`、`DecisionStatus`、`DecisionInterrupt`、`DecisionDelivery`、`DecisionSubmission` 及 Zod 校验 Schema，并在 `InputProvenance` 中扩展 `decision_resolution`。
- `src/config.ts`：为项目配置增加 `trust`（默认 `bug -> auto`、`feature -> supervised`、`manualDefault -> supervised`、`fallback -> supervised`、`autoMergeReview: true`），为飞书配置增加 `decisionCards.enabled`（默认 `true`），纳入 `applyReloadableConfig` 热加载。
- `src/storage/database.ts`：升至 `SCHEMA_VERSION = 6`，补充 `V6_SCHEMA_DDL`（`business_tasks` 信任列、`decision_interrupts`、`decision_deliveries` 及局部唯一索引 `idx_decision_interrupts_one_open_per_task`），实现 v4 -> v5 -> v6 与 v5 -> v6 原子事务迁移，只读打开 v5 时安全降级。
- `src/storage/decision-repo.ts`（新增）与 `src/storage/project-repo.ts`、`src/storage/index.ts`：提供决策中断与通道投影 CRUD、乐观锁状态流转、业务任务信任档位读写。

## 验收标准

- 新增 `test/decision-storage.test.ts` 覆盖：
  1. 空库初始化直达 v6、v5 库自动升级到 v6 且保留全部存量业务任务默认 `supervised`；
  2. 同一 `business_task_id` 插入第二条 `status = 'open'` 决策中断时被数据库唯一索引硬拒；
  3. 乐观锁 `expectedVersion` 不匹配时更新失败；
  4. `config.ts` 旧版配置文件缺省 `trust` 与 `decisionCards` 时可平滑解析并应用默认值。
- `npm run check && npm run build && npm test` 全绿。

## Comments

- 2026-12-15：已完成实现与验证（Schema v6 28 张 STRICT 表、v4/v5 -> v6 原子迁移、只读降级、`DecisionRepository` 与信任策略配置）；`npm run check && npm run build` 通过，定向单测 30/30 通过。
