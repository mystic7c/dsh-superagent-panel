---
type: feat
title: S2 Worker Red 证据上报与 spec-v1 行为场景覆盖校验（UC-METHOD-RED）
---
背景：方法论文档 §7.4（S2）要求 worker 上报真实 Red（失败测试）证据，执行器持久化带 sha256 的工件并在 implement 节点输出 redEvidence；spec-v1 行为场景须被 Red 覆盖，纯重构/文档/基础设施变更允许为空但需说明原因，且 worker 声明不能冒充程序证据。

修改点：`lib/live/worker-tools.js` 新增 `red` 报告事件与 `superagent_report_red` 工具（`scenarioIds` 非空数组、`command` 非空、`exitCode` 非 0 有限数字、`artifact` 非空），`appendReportEvent` 强校验、`readWorkerReport` 返回按既有上限截断并裁剪的 `red` 列表；`lib/live/attachments.js` 将 Red 记录持久化为 `<stateDir>/artifacts/<runId>/red-N.json` 并记录 `ref/sha256/bytes`，`artifact` 指向边界内可读文件时把经 `sanitizeText` 脱敏、24KB 字节上限裁剪的失败输出写入工件并标记 `truncated`，记录带 `verifier:{kind:'worker'}` 且不进入程序验证台账；`lib/live/evidence.js` 导出 `clipBytes`；`lib/live/executor.js` 的 `normalizeReport` 保留有上限的 `red` 列表并更新 method brief 文案；`lib/live/workflow-run.js` 的 implement 节点（method@1 change）在成功与 workflow-held 两条路径统一校验：spec-v1 报告触及的 H/E/INV 行为场景须被带持久化身份且 `verifier.kind='worker'` 的 Red 覆盖，无可测行为场景时无 Red 须给出非空 `redExemptReason`，成功后 `outputs.redEvidence` 记录持久化 Red 列表，缺项沿用 `workflow.method-report-missing-fields` 与 `report-invalid` 路由，旧模板行为不变；同步更新 brief 提示。

验证：`node --test lib/live/*.test.js`（2067 项全部通过，含新增 worker-tools/attachments/executor/workflow-run Red 正反例）；
