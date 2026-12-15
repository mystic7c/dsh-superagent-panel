# 契约冻结与目标预检（S1）

## 背景

依据 `docs/plans/methodology-implementation.md` §5.4 与 §7.1：契约记录方法 profile/digest/risk 与 AC 场景类型；目标草案、自主推进预检与开目标按 enforce/shadow/legacy 模式执行方法预检。

## UC-METHOD-CONTRACT 契约方法字段与目标预检

| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |
| --- | --- | --- | --- | --- | --- |
| AC-METHOD-CONTRACT-01 | 契约方法字段与场景 kind | 构造或刷新工作流契约，AC 编号含 H/E/INV 后缀或为旧 AC 编号 | 扩展 `buildContract`/`workflowContractOf`：契约写入 `methodProfile`、`methodDigest`（profile + 生效仓库 method 配置规范化后的 sha256）、`risk`（L/M/H）；每条 AC 带由编号后缀派生的 `kind`（H/E/INV，旧 AC 为 undefined）；`acDigest` 仍基于 id/title/scenario/action/expected；`methodDigest` 进入节点输入 digest/工单输入 | 契约含 methodProfile/methodDigest/risk 且 risk 取值合法；kind 派生准确且不改变旧 acDigest；method 配置变化使节点输入 digest 变化（旧结果 stale）；无方法字段的旧目标保持旧行为；新增测试覆盖 | 契约 |
| AC-METHOD-CONTRACT-02 | 目标方法预检 | 仓库 `method.mode=enforce` 且 spec-v1 probe 非 complete，或 `shadow`/legacy `ac-table`，或 H 风险目标开启自主推进 | 在 `goalDraft`/`autonomyPreflight`/`openGoal` 增加方法预检：enforce 且 spec-v1 probe 非 complete 时拒绝开 workflow 目标并返回缺失项诊断错误；shadow 写合规告警不阻断；legacy ac-table 行为不变；H 风险且未允许 `allowHighRisk` 时自主推进阻断或要求人工确认；确认卡数据暴露 SPEC 路径/版本/状态/场景/风险/检查/未决项 | enforce 下不合规输入被拒绝且错误列出缺失项；shadow 下不阻断且告警可见；ac-table 旧仓库可正常开目标；H 风险预检按默认 `allowHighRisk=false` 阻断并带可诊断原因；新增测试覆盖 | 契约 |
| AC-METHOD-CONTRACT-03 | 兼容回归与文档 | 完成上述改动后 | 补 changelog.d 碎片说明背景/修改点/验证数字；运行完整检查 | 既有目标/工作流测试全部通过；新增测试通过；`node --test lib/live/*.test.js`、`node scripts/check-keys.mjs`、`node scripts/gates.mjs` 通过；不升版本、不改 CHANGELOG | 单测 |
