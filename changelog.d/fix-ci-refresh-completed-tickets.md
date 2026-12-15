---
type: fix
title: 定时任务不再刷新已完成（已验收）工单的 CI 与状态
---
背景：`verifyOpenTickets` 只按状态筛选观察中的工单，已验收（`links.acceptance.ok === true`）的工单状态仍可能是 `merged` 或 `deployed`，因此每轮定时任务都会继续调用 `refreshTicketCi` 与 `verifyTicket`，把已完成工单的 `updatedAt` 反复刷新成最新时间。

修改点：`lib/live/engine.js` 的观察工单过滤条件排除已验收工单；已验收工单不再被定时刷新 CI 或重新校验。`lib/live/engine.test.js` 增加回归测试，覆盖已验收的 `merged` / `deployed` 工单不触发 CI 刷新与校验、`updatedAt` 保持不变，未验收的 `merged` 工单仍正常观察。

验证：`node --test lib/live/engine.test.js`（新增断言通过）；其余最低闸门见提交记录。
