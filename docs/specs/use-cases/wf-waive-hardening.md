# 工作流用量豁免的 store 层健壮性规格

## 背景

`workflow.waive-usage` 动作已由 G-000007 交付，但复核发现：`WorkflowStore.waiveAttemptUsage` 的 `actor` 是可选参数，
省略时会写入 `usageWaiver.actor: null`，重新加载时结构校验会要求非空 actor，令整个台账进入 blocked 只读阻塞。
动作路径会注入合法 actor，但直接调用 store 层不应产生损坏台账。本规格收紧 store 层校验，并回归动作路径与结构校验的兼容性。

## UC-WF-WAIVE-HARDEN 用量豁免台账健壮性

| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |
| --- | --- | --- | --- | --- | --- |
| AC-WF-WAIVE-HARDEN-01 | 未提供操作者的 store 豁免被拒绝且台账可读 | 直接调用 `WorkflowStore.waiveAttemptUsage`，预留为 consumed 且未上报用量 | 分别省略 actor、传空串、传非字符串，并对照提供合法 actor | 前三种返回明确拒绝，不创建 `usageWaiver`、不追加预算变更、state 文件字节不变；不会写出 `actor: null` 导致重载被判 blocked；合法 actor 时正常写入且重载可读 | 单测 |
| AC-WF-WAIVE-HARDEN-02 | 目标动作继续由服务端注入操作者 | 通过 `workflow.waive-usage` 动作豁免，payload 省略 actor 或伪造 actor | 调用 GoalStore/Engine 动作路径并重放一次 | 始终记录服务端注入的操作者（请求体 actor 被忽略）；省略 actor 时回退为有效默认操作者；成功与 requestId 重放语义不回归 | 单测 |
| AC-WF-WAIVE-HARDEN-03 | 有效豁免台账结构校验与旧台账兼容 | 台账含合法 `usageWaiver`，或历史预留没有 `usageWaiver`，或存在 actor 为空/非字符串的损坏 `usageWaiver` | 重载并做结构校验 | 前两种可正常读取不 blocked（旧台账不要求新字段）；损坏的 `usageWaiver` 仍判为结构问题（blocked），不静默接受 | 单测 |
