# 工作流用量未知保守冻结的可审计人工收口规格

## 背景

`lib/live/workflow-store.js` 对未上报 usage 的已消费尝试保守冻结 token 预算（`tokenBudgetOf` 的
`unknownUsageAttempts` / `accountingHolds`），当前没有任何面板动作可以解除该冻结，只能人工修改
`workflow/<goalId>/state.json`。本规格要求增加可审计的 `workflow.waive-usage` 目标动作：由操作者明确豁免某次
未上报用量的尝试（保持「未上报」事实，不伪造 0 用量），使工作流能继续派发后续节点；豁免须留痕、可重放幂等、并保持
对其他未知用量尝试的保守冻结。

## UC-WF-USAGE-WAIVE 工作流用量豁免

| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |
| --- | --- | --- | --- | --- | --- |
| AC-WF-USAGE-WAIVE-01 | 未上报用量的尝试可被豁免并留痕 | 工作流因存在 consumed 且 usageReported 非真的预留（或未知状态预留）而处于 token 保守冻结 | 对目标调用 `workflow.waive-usage`（payload 指定 reservationId 与 reason），由已认证操作者执行 | 该预留被标记为操作者已豁免（记录操作者、时间、reason、reservationId），从 unknownUsageAttempts/accountingHolds 移除；预留仍保留 usageReported 非真与原始 tokens，不写成 usageReported=true、不把 0 伪装成已上报用量；返回包含决定记录 id 的回执 | 单测 |
| AC-WF-USAGE-WAIVE-02 | 豁免动作的校验与幂等 | reservationId 不存在、已释放或已上报用量、reason 为空、目标非活跃工作流或不存在该预留 | 分别调用 `workflow.waive-usage`；以及用相同 requestId 重放一次已成功的豁免 | 非法请求以明确错误拒绝（4xx 语义）且不改变台账；同一 requestId 重放返回同一回执、不重复追加决定或重复改账；不同操作者/不同 requestId 各自留痕；豁免记录持久化在台账并可回读 | 单测 |
| AC-WF-USAGE-WAIVE-03 | 豁免后工作流恢复推进且只豁免指定尝试 | 存在一个以上未上报用量的预留，只豁免其中一个 | 调用 `workflow.waive-usage` 后触发工作流推进 / 下一次派单 | 被豁免预留不再参与保守冻结，工作流可继续预留并派发下一节点，无需手工改 state.json；其余未豁免的未知用量尝试仍造成 token 保守冻结；预算计数不因豁免扣减或重报 token | 单测 |
