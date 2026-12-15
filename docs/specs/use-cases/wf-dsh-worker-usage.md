# DSH 进程内工作器用量上报规格

## 背景

面板的 `dsh` 后端（进程内 worker，`lib/live/worker.js`）在 `turn/end` 时只返回文本、工具与结束原因，不汇总
`assistant/message` 事件自带的 `usage`（DSH `TokenUsage`：`inputTokens`/`outputTokens`/`totalTokens`/`cacheReadTokens`/
`cacheWriteTokens`），导致执行器结算时预留停留在未上报用量，工作流触发 token 保守冻结。本规格要求把 DSH 会话真实
上报的用量聚合进 worker 结果并交由既有结算路径记账；缺失或非法用量保持未上报语义，绝不伪造 0。

## UC-WF-DSH-USAGE DSH 工作器用量上报

| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |
| --- | --- | --- | --- | --- | --- |
| AC-WF-DSH-USAGE-01 | 聚合 DSH 会话用量并归一化 | 一次 worker 会话有多个 `assistant/message` 事件（可带 `usage.inputTokens`/`outputTokens`/`totalTokens`/`cacheReadTokens`），也可能有事件缺失或字段非法 | 运行 `lib/live/worker.js` 的 worker 并通过 fakeHost 发出这些事件 | 返回结果带规范化 `usage = {input_tokens, output_tokens, total_tokens}`：input/output 为所有合法步骤的安全非负整数之和，`total_tokens = input_tokens + output_tokens`（不重复计入缓存），合法 `cacheReadTokens` 之和作为可选 `cached_input_tokens`；缺失/非法/负数/NaN/非整数字段被忽略，不使用其臆造 0；没有任何合法用量时不出现 `usage` 键；既有 text/toolCalls/reason/events/超时等行为不变 | 单测 |
| AC-WF-DSH-USAGE-02 | 执行器按上报用量结算 | 执行器对 DSH worker 尝试结算时分别收到带 normalized usage 与不带 usage 的结果 | 经既有 `settleWorkflowAttempt`/`usageTokensOf` 结算路径处理 | 带有效 usage 时预留 `usageReported=true` 且 tokens 等于 `total_tokens`，不再进入未知用量保守冻结；不带 usage 时保持未上报（不写 0）并仍触发既有保守冻结与豁免语义；缓存字段不计入扣费 | 单测 |
| AC-WF-DSH-USAGE-03 | 回归覆盖与文档 | 新增聚合与结算行为后 | 运行 DSH worker 与执行器相关单测，并提交 changelog.d 碎片 | 新断言覆盖多事件求和、缺字段/非法字段、无用量、缓存不重复计费、结算记账与未知冻结回归；`lib/live/worker.test.js`、`lib/live/executor.test.js` 通过；changelog.d 碎片写明背景/修改/验证 | 单测 |
