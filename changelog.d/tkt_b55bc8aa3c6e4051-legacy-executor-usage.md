---
type: feat
title: 旧执行器结果回写登记运行归属与用量
---
背景：独立内核兼容路径结算预算时要求运行属于当前工单并从运行记录读取用量；此前 `legacy-settle` 不能登记归属或用量，真实旧执行器回写会被保守拒结算或冻结。

修改点：`lib/orchestration/legacy-runtime.js` 的 `normalizeSettlementOutcome` 接受可选 `usage`/`worker.usage`（snake_case 与 camelCase 等价字段，非负安全整数、非法/未知/别名冲突 400 拒绝，双来源规范化一致），`settleLegacyTicketLocked` 与注入执行器分支按 `runId` 创建或匹配运行归属后把用量写入运行副本 `live-state.json` 的 `runs[].worker.usage`，已有运行仅补空 `ticketId` 且拒绝跨工单/目标/节点归属冲突，终态幂等比较纳入用量，ticket 与 run 同次原子落盘；缺失用量不写用量、保持 `usageReported:false` 未知语义，兼容推进继续按共享归属与单次计量结算，运行缺失或归属不符停 `waiting-external`（`run-owner-mismatch`）且不采纳外部用量。`lib/live/legacy-runtime.test.js` 与 `lib/live/shared-constraints.test.js` 补回写归属/用量/缺失/非法/冲突/重放/重启/迟到确认/归属拒绝回归。

验证：新增 4 项 AC 回归；`node --test lib/live/*.test.js` 2382/2382、`node --test scripts/release.test.mjs`、`node scripts/render-check.mjs`、`node --check index.js`、`node scripts/build-client.mjs --check`、`node scripts/check-keys.mjs`、`npm run types`、`npm run check:js`、`node scripts/check-method.mjs` 通过；不改客户端、不升版本、不改 `CHANGELOG.md`。
