# Worker Red 证据上报（S2）

## 背景

依据 `docs/plans/methodology-implementation.md` §7.4：worker 可通过报告工具上报真实 Red（失败测试）证据；执行器持久化带 sha256 的工件并在 implement 节点输出 redEvidence；不冒充程序证据。

## UC-METHOD-RED Worker Red 证据

| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |
| --- | --- | --- | --- | --- | --- |
| AC-METHOD-RED-01 | red 工具与事件校验 | worker 调用 `superagent_report_red` 或写入 red 报告事件，参数合法或缺失/非法 | `lib/live/worker-tools.js` 增加 `red` 报告事件与工具 `superagent_report_red`：`scenarioIds` 必填非空数组、`command` 必填非空、`exitCode` 为非 0 数字、`artifact` 为失败输出路径或摘要；`appendReportEvent` 校验；`readWorkerReport` 返回 `red` 列表并沿用既有上限截断 | 合法 red 事件被接受并可读回；空 scenarioIds/空 command/exitCode 为 0 或非法类型被拒绝且不写入；超限截断符合既有约定；旧报告事件与四工具行为不变；新增测试覆盖 | 单测 |
| AC-METHOD-RED-02 | 持久化与 implement 输出 | implement 节点 worker 上报 Red 记录；或 spec-v1 行为场景缺少 Red 覆盖/纯重构无 Red | 执行器把 Red 记录持久化为带 sha256 的 artifact 引用，并在 implement 节点 `outputs.redEvidence` 记录；spec-v1 下本次相对基线新增/修改的行为场景需有 Red 记录覆盖，纯重构/文档/基础设施变更允许为空但需在报告中说明原因；记录标记 `verifier.kind='worker'` 声明证据，不冒充程序证据；证据文本沿用 `evidence.js` 脱敏与裁剪规则并受 artifact 大小上限约束 | Red 工件落盘且引用含 sha256，大小受限；有 Red 的 implement 通过校验并写入 redEvidence；缺 Red 且无合理说明的行为场景不被判成功；纯重构有原因说明可通过；verifier 标识为 worker；新增测试覆盖 | 单测 |
| AC-METHOD-RED-03 | 回归与文档 | 完成上述改动后 | 补 changelog.d 碎片说明背景/修改点/验证数字；运行完整检查 | 既有 worker-tools/executor 测试全部通过；新增测试通过；`node --test lib/live/*.test.js`、`node scripts/check-keys.mjs`、`node scripts/gates.mjs` 通过；不升版本、不改 CHANGELOG | 单测 |
