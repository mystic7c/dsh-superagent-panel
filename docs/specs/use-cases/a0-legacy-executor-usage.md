# A0-A 旧执行器结果回写的运行归属与用量上报

## 背景

独立内核兼容路径的预算结算要求运行属于当前工单（`runOwnershipProblem` 检查 `run.ticketId` 等绑定）并从运行记录读取用量（`runUsageTokensOf`）。但 `legacy-settle` 回写只接受 status、report、candidate、runId、error，无法记录用量或创建带 `ticketId` 的运行行：真实旧执行器不写 `runs.ticketId` 或用量时会被保守拒结算或冻结。本规格要求结果回写能安全登记运行归属与用量，缺失用量仍保持未知而不伪造零。

## UC-LEGACY-EXECUTOR-USAGE 旧执行器回写归属与用量

| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |
| --- | --- | --- | --- | --- | --- |
| AC-LEGACY-EXECUTOR-USAGE-01 | 结果回写可携带用量与运行归属 | 旧执行器调用 `legacy-settle TICKET_ID outcome.json` 回写终态并上报用量 | outcome 允许可选 `usage`（`input_tokens`/`output_tokens`/`total_tokens` 或 camelCase 等价字段）与可选 `worker.usage`；校验为非负安全整数、缺失或非法拒绝或按未知处理；把用量写入运行副本 `live-state.json` 对应运行记录，并在运行行缺失时按 `runId` 创建带 `ticketId`、可选 `goalId`/`nodeId`、`status` 的运行记录；已有运行只允许在归属匹配时补写 `ticketId` 与用量 | 回写后 `runUsageTokensOf` 能读到真实用量并在预算结算中只计一次（重复同结果回写幂等不重复计量，异结果终态仍 409）；未上报用量保持 `usageReported:false` 的未知语义、不伪造为零也不阻塞结算；跨工单/目标/节点的运行引用仍被归属校验拒绝；运行副本持久化与重启幂等。单测覆盖正常、缺用量、非法用量、冲突与跨工单拒绝 | 契约 |
| AC-LEGACY-EXECUTOR-USAGE-02 | 兼容运行时结算使用归属与用量 | `advance-legacy`/内核推进结算旧工作流节点时读取返回的运行与用量 | 结算路径在运行行存在时核对归属并采用其用量；运行行缺失或归属不符时按既有规则停 `waiting-external`（`run-owner-mismatch`）并保留 `unknown` 占用，不采纳外部用量；退出未确认仍由 `runExitUnconfirmed` 门禁拦截，迟到可信确认恢复时 `unknown` 到 `consumed` 只补增不重复计费 | 正常成功/失败/未启动/退出未知四类结算按共享规则落账；带用量回写后节点结算的 `usageReported` 为真、缺失用量保持未知；重启前后与重复推进幂等；内嵌与兼容共享约束测试通过 | 单测 |
| AC-LEGACY-EXECUTOR-USAGE-03 | 回归与文档 | 完成改动后 | 补 changelog.d 碎片；更新进度/证据文档（`docs/ac-orch-progress.md` 相关条目与 A0 说明）；运行完整检查 | 既有 `legacy-settle` 行为与共享约束不回退；Host 测试、发布工具测试、渲染检查与完整 gates 通过；不升版本、不改 CHANGELOG | 单测 |
