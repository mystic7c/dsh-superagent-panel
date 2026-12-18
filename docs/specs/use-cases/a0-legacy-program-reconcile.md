# A0-A 旧兼容路径程序槽位人工核对入口

## 背景

独立内核兼容入口的旧工作流推进在重启后发现遗留 `reserved` 程序槽位会把预留转为 `unknown` 并把节点停在 `workflow.program-reconcile`、阻止自动重放；内嵌路径已有 `WorkflowStore.reconcileProgramSlot` 与 `workflow.reconcile-program` 动作及面板弹窗，旧 HTTP 写代理白名单与旧兼容运行时还没有对应入口，停在 `workflow.program-reconcile` 的旧目标只能手工改台账。本规格要求把人工核对接到旧兼容路径，并与内嵌共用同一套槽位核对约束。

## UC-LEGACY-PROGRAM-RECONCILE 旧兼容程序槽位核对

| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |
| --- | --- | --- | --- | --- | --- |
| AC-LEGACY-PROGRAM-RECONCILE-01 | 旧兼容程序槽位核对路由 | 独立内核兼容入口的旧 HTTP 写代理遇到停在 `workflow.program-reconcile` 的旧工作流目标 | `POST engine/goal/:id/action` 白名单新增 `workflow.reconcile-program`（字段：`slotId`、`outcome` 为 `consumed` 或 `released`、`reason`、`expectedRevision`、`expectedTarget`、`requestId`）；经共享约束核对运行副本中 `unknown` 程序槽位，写不可变决定记录（结论、原因、操作者、槽位快照、契约修订/目标）与索引 | 操作者由服务端注入，忽略请求体 `actor`；同一 `requestId` 幂等、另一决定冲突；`reserved` 槽位、非程序槽位、目标或修订/目标快照不一致、已核对槽位拒绝；核对后停在 `workflow.program-reconcile` 的节点回到 `pending`、台账 `waiting` 回 `active`，后续 `advance-legacy` 按台账事实重判；`consumed` 确认已发生的外部动作后同一动作键不得重新预留，`released` 重新武装并清除上一轮核对标记。单测覆盖成功、幂等、冲突、过期、重启持久与插件路由授权 | 契约 |
| AC-LEGACY-PROGRAM-RECONCILE-02 | 共享约束与旧兼容回归 | 内嵌与旧兼容两路的程序槽位核对语义一致 | 从 `WorkflowStore.reconcileProgramSlot` 抽出可复用的纯约束（如 `reconcileProgramSlotInState`）供内嵌与旧兼容运行时共用；旧兼容核对保留原有并发互斥与运行副本持久化 | 内嵌 `workflow.reconcile-program` 行为与文案不回退；新增或扩展测试覆盖旧兼容核对 `unknown`→`released` 后节点恢复并完成、`unknown`→`consumed` 后不可重放、重启前后幂等与插件 HTTP 写代理 | 单测 |
| AC-LEGACY-PROGRAM-RECONCILE-03 | 回归与文档 | 完成上述改动后 | 补 changelog.d 碎片；更新进度/证据文档（如 `docs/ac-orch-progress.md` 的相关条目与证据）；运行完整检查 | 新增与既有 Host 测试、发布工具测试、渲染检查与完整 gates 通过；不升版本、不改 CHANGELOG | 单测 |
