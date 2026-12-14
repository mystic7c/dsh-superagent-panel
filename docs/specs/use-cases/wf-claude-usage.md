# Claude CLI 工作器用量上报规格

## 背景

工作流台账的 token 预算依赖 worker 上报的真实用量：未上报用量的已消费尝试会被保守冻结，直到操作者显式豁免。
Codex 后端已从流事件 `turn.completed` 的 `usage` 提取并上报；`lib/live/worker-cli.js` 的 `parseClaudeStream` 目前
只取文本与结果事件，不读取 Claude CLI `result` 事件中的 `usage`，导致 Claude 后端的 worker 节点永远不回报用量。
本规格补齐 Claude 后端的用量提取、CLI worker 结果透传与结算口径，不伪造缺失的用量数字。

## UC-WF-CLAUDE-USAGE Claude CLI 用量提取与上报

| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |
| --- | --- | --- | --- | --- | --- |
| AC-WF-CLAUDE-USAGE-01 | parseClaudeStream 提取归一化用量 | Claude 流中出现 result 事件，其 usage 含数值 input_tokens/output_tokens（可选数值 cache_read_input_tokens） | 调用 parseClaudeStream 解析包含若干 assistant/result 行的流 | 返回 usage 为 `{input_tokens, output_tokens, total_tokens}`（total_tokens = input_tokens + output_tokens，不重复计入缓存），有数值 cache_read_input_tokens 时附带 `cached_input_tokens`；以最后一条 result 事件为准；缺失、非数值、负数或 NaN 的字段不臆造，任必需字段（input_tokens/output_tokens）无效时不产出 usage 字段 | 单测 |
| AC-WF-CLAUDE-USAGE-02 | Claude CLI worker 结果透传用量 | 后端为 claude，CLI 输出流含合法 result usage（或缺失/非法 usage） | 运行 runCliWorker / worker 入口 | 合法时 worker 结果顶层带同一归一化 usage 字段；缺失或非法时结果不含 usage 字段且不写 0；text/sessionId/isError/error/events 与既有行为不变 | 单测 |
| AC-WF-CLAUDE-USAGE-03 | 结算按上报用量记账并保留未知语义 | 执行器结算一次 worker 尝试：分别传入带 usage 与不带 usage 的 worker 结果 | 经执行器结算路径调用 settleAttempt（及 usageTokensOf 口径） | 带有效 usage 时预留记录 usageReported=true 且 tokens 等于归一化 total_tokens，不再触发保守冻结；不带 usage 时保持未上报、tokens 不写 0，仍触发既有保守冻结并在豁免后恢复；缓存字段不计入 charge | 单测 |
