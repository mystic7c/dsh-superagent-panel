---
type: fix
title: 历史截断的结构化报告在验证台账与任务交接中显示可读摘要
---
背景：早期工作流节点与运行交接只保存了报告的前 200/300 字，截断后的 JSON 代码围栏无法解析，验证台账和
任务交接直接把原始 JSON 当成正文展示（「json」「结构化报告」无法阅读）。

修改点：`client/src/util.js` 的 `parseStructuredReport` 在完整 JSON 解析失败后，从截断的围栏/裸 JSON 中提取已知顶层
摘要字段（scope、verdict 等），`structuredSummaryText` 支持评审结论。两类历史数据都继续走原有可读结构化视图，
原始 JSON 只在默认折叠的「查看原始数据」中保留。`scripts/render-check.mjs` 新增截断节点摘要和截断交接摘要回归断言。

验证：`node --test lib/live/*.test.js`（2179/2179）、`node --test scripts/release.test.mjs`（12/12）、
`node scripts/render-check.mjs`（768/768，另 1 项既有 skip）；`node --check index.js`、`node scripts/build-client.mjs --check`、
`node scripts/check-keys.mjs`、`npm run types`、`npm run check:js`、`node scripts/check-method.mjs` 通过。
