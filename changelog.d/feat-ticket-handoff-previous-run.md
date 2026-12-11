---
type: feat
title: 任务交接卡的原 Run 可直接打开
---
背景：C1 接手要求核对原 Run 与新 Run。交接卡已显示「上一次运行 <run>」，但只是一段文字；接手人仍要去运行记录里再找一遍原 Run。
卡片承诺「每条事实都带能追溯的来源」，原 Run 中断原因与前后关系正是接手前最常回看的对象。

修改点：`client/src/ticket-detail.js` 把 `TicketHandoffCard` 的「上一次运行」改成「上一次运行 + 可点的 Run ID」，点击走
既有 `onOpenRun`，与最近一次运行、运行记录里的上一轮入口一致；新增 `detail.handoffPrevRunLabel` 中英文 key，移除不再使用的
`detail.handoffPrevRun`。`scripts/render-check.mjs` 的失败工单夹具补 `previousRunId`，新增断言：卡片出现原 Run 按钮；点击后
面板记住的路由固定到该 `run`。`docs/pages.md`、`docs/handoff.md` 同步。

验证：`node scripts/build-client.mjs` 与 `--check`、`node scripts/check-keys.mjs`（1398/562/2004）、`npm run types`、`npm run check:js`、
`node --test lib/live/*.test.js`（1166/1166）、`node --test scripts/release.test.mjs`（12/12）、
`node scripts/render-check.mjs`（532 条 0 失败，1 项 UAT 夹具跳过）全绿。未启动真实 DSH 实例；原 Run 目标来自夹具中的
`run_demo_failed`，只验证页面链接与路由固定，不改动真实运行台账。
