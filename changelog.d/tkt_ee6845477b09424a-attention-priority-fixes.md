---
type: fix
title: 修复待办置顶与合并提醒的路由、键校验和决定状态同步
---
背景：复核发现 `POST engine/attention/pin` 与 `POST engine/notification/:id/read|close` 路由分段数判断错误导致接口不可达，置顶键只校验目标前缀未校验当前待办项，intake 决定按原动作处理或关闭工单后仍显示为待处理。

修改点：修正两处路由的 `segments.length`，并让置顶校验错误带 `httpStatus` 正确返回 400/409；`_attentionPinEligible` 通过当前目标投影校验 attention 项存在；`reminderDecisionStatus` 与 intake 事件派生读取工单终态/验收链接，使原动作处理后决定解析且不影响其余决定。补充 `lib/live/attention-priority.test.js` 覆盖路由可达、非法键拒绝、合并提醒部分处理与关闭工单后的状态同步。

验证：`node --test lib/live/attention-priority.test.js` 7/7 通过；`node --test lib/store.test.js lib/live/*.test.js` 2481/2481 通过；`node scripts/render-check.mjs`、`node scripts/check-keys.mjs`、`node scripts/build-client.mjs --check`、`npm run check:js`、`node --check index.js`、`node scripts/check-method.mjs` 通过。
