---
type: feat
title: 任务交接卡的下一步直达对应区块
---
背景：交接卡把「下一步做什么」放在最后一行，但此前只是一句文字；失败、闸门、待验收等状态的入口仍要去未决列表或页面区块里找。
接手人已经读到「重试失败的运行」「审阅证据并验收」时，下一步应该就在这句话旁边。

修改点：`client/src/ticket-detail.js` 新增 `handoffNextJump`，按与 `handoffNextStep` 相同的状态顺序给出页面区块：
答问 → `sa-answer`、闸门待决定 → `sa-ticket-gates`、中断/停止或失败 → `sa-ticket-runs`、待验收 → `sa-acceptance`；
不渲染区块的状态（执行中、可发布、已验收等）返回空。`TicketHandoffCard` 在有入口时于下一步后显示「去处理」文本链接，
点击走既有 `onJump`。发布等页头动作保持原处，不伪造页面没有的入口。`docs/pages.md`、`docs/handoff.md` 同步。

验证：`node scripts/build-client.mjs` 与 `--check`、`node scripts/check-keys.mjs`（1398/562/2004）、`npm run types`、`npm run check:js`、
`node --test lib/live/*.test.js`（1166/1166）、`node --test scripts/release.test.mjs`（12/12）、
`node scripts/render-check.mjs`（530 条 0 失败，1 项 UAT 夹具跳过）全绿。新增断言覆盖：失败工单的下一步链接把跳转导航切到
「运行记录」；待验收工单的下一步链接切到「验收」。未启动真实 DSH 实例，UI 行为由固定夹具回归覆盖。
