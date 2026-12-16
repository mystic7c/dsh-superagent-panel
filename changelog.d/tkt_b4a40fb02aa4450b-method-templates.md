---
type: feat
title: 工作流模板输入摘要纳入风险等级并补齐四维评审路由断言（UC-METHOD-TEMPLATES）
---
背景：方法论 §7.3（S2 / UC-METHOD-TEMPLATES）要求节点输入身份由契约修订、spec、方法和风险共同决定；风险变化必须让成功节点失效重开，同时旧契约摘要保持兼容。模板版本、四维评审严格解析与失败路由已在既有实现中落地，本票补齐风险摘要缺口并用端到端测试锁住三类路由与候选绑定。

修改点：`lib/live/workflow.js` 的 `nodeInputDigestOf` 接收可选 `risk`，按去空白大写归一化后仅在非空时进入 canonical JSON（缺省/空值保持旧摘要不变）；`lib/live/workflow-run.js` 的 `inputDigestsOf` 从 `contract.risk` 传入。`lib/live/method-contract.test.js` 补充风险摘要稳定性、归一化、与旧摘要兼容及 `inputDigestsOf` 透传断言；`lib/live/workflow-run.test.js` 补充 method@1 四维评审端到端断言：代码缺陷 FAIL 经 `advanceWorkflow` 回到 implement 新一轮并携带上一候选、结构非法/缺维度走 `waiting-external`、业务歧义回 `draft-requirements` 等人工、评审结论绑定候选且换候选后旧评审失效重开。`change@4`、`validation-only@2`、`converge@3`、`investigate-change@2` 及旧版本保留、未知版本拒绝沿用既有实现，不重复修改。

验证：`node --check index.js`、`node scripts/build-client.mjs --check`（34 modules，产物最新）、`node scripts/check-keys.mjs`、`npm run types`、`npm run check:js` 通过；`node --test lib/store.test.js lib/live/*.test.js` 2062/2062 通过；`node --test scripts/release.test.mjs` 12/12 通过；`node scripts/render-check.mjs` 通过（1 项既有预期 skip）。未改客户端源码，无需重建 `client/index.js`。
