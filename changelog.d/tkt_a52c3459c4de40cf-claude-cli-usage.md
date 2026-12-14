---
type: fix
title: Claude CLI worker 从 result 事件提取并上报归一化用量
---
背景：`parseClaudeStream` 只取文本与结果事件，不读取 Claude CLI `result` 事件中的 `usage`，导致 Claude 后端的 worker 节点永远不回报用量，结算后进入 token 保守冻结，直到操作者显式豁免。

修改点：`lib/live/worker-cli.js` 的 `parseClaudeStream` 以最后一条 `result` 事件为准，将 `input_tokens`/`output_tokens` 归一化为 `{ input_tokens, output_tokens, total_tokens }`（`total_tokens = input_tokens + output_tokens`，缓存不计费），仅在 `cache_read_input_tokens` 为有效非负安全整数时附带 `cached_input_tokens`；缺失或非法用量不产出 `usage` 字段、不回退前一条 result、不写 0。`runCliWorker` 既有条件透传保持不变（缺失时结果不含 `usage` 键）。`lib/live/worker-cli.test.js` 补 AC-WF-CLAUDE-USAGE-01/02 断言；`lib/live/executor.test.js` 补 AC-WF-CLAUDE-USAGE-03 端到端断言（按上报 `total_tokens` 记账、缓存不计费、未上报/非法用量触发 conservative-hold，豁免后恢复且不伪造 `usageReported`/tokens）。

验证：定向单测 `node --test lib/live/worker-cli.test.js lib/live/executor.test.js lib/live/workflow-store.test.js` 355/355；全量 Host 测试 `node --test lib/store.test.js lib/live/*.test.js` 1889/1889；`node --check index.js`、`node scripts/build-client.mjs --check`、`node scripts/check-keys.mjs`、`npm run types`、`npm run check:js`、`node scripts/render-check.mjs`、`node --test scripts/release.test.mjs`（12/12）与 `node scripts/check-docs.mjs` 均通过。
