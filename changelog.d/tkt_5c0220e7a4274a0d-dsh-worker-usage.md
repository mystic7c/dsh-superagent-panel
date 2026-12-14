---
type: fix
title: DSH 进程内 worker 聚合 assistant/message 用量并上报
---
背景：`lib/live/worker.js` 的 `assistant/message` 监听器只取文本、工具与结束原因，不读取 `event.data.usage`，DSH worker 完成后结果没有 `usage`，执行器按未上报用量结算并触发 token 保守冻结，需要人工豁免后才能继续消耗预算。

修改点：`lib/live/worker.js` 在 worker 会话作用域内累计全部 `assistant/message` 的合法 `event.data.usage`（含空内容事件），仅接受 `inputTokens`/`outputTokens` 为安全非负整数且累加不溢出的步骤，归一化为 `{ input_tokens, output_tokens, total_tokens, 可选 cached_input_tokens }`，缓存读仅在合法时附带且不计入 total；缺失或非法用量保持无 `usage` 键，超时、错误/停止、正常完成三条返回路径均按需附带。`lib/live/executor.js` 在写入 `run.usage` 与 `run.repairs[].usage` 前用 `usageTokensOf(usage) !== undefined` 守卫，沿用既有 `settleWorkflowAttempt`/`usageTokensOf` 结算口径。`lib/live/worker.test.js` 与 `lib/live/executor.test.js` 补 AC-WF-DSH-USAGE-01/02/03 断言（多事件求和、缓存不计费、空内容事件、作用域外忽略、非法字段与溢出忽略、三条返回路径、DSH 结算、保守冻结/豁免与修复轮记录）。

验证：定向单测 `node --test lib/live/worker.test.js lib/live/executor.test.js` 262/262；全量 Host 测试 `node --test lib/store.test.js lib/live/*.test.js` 1898/1898；`node --test scripts/release.test.mjs` 12/12；`node --check index.js`、`node scripts/build-client.mjs --check`、`node scripts/check-keys.mjs`、`npm run types`、`npm run check:js`、`node scripts/render-check.mjs`（SKIPPED 1）与 `node scripts/isolated-verify.mjs`（PASS）均通过。
