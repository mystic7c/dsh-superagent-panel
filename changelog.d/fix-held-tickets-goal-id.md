---
type: fix
title: 收口目标时按工单顶层 goalId 清理遗留的 workflow-held 工单
---
背景：已收口目标的实施工单会停在 workflow-held 并留在执行队列。真实的 workflow 工单把目标关联放在顶层 `ticket.goalId`，`workflow.goalId` 并不存在，但 `retireHeldTickets` 只认后者；工作流返工查找上一轮候选时也只认后者。

修改点：`lib/live/workflow-run.js` 的 `retireHeldTickets` 与返工候选查找统一按 `ticket.workflow?.goalId ?? ticket.goalId` 匹配目标，兼容旧数据与真实工单。补测试覆盖顶层 goalId 的清理范围（同目标当前尝试、其他节点、其他目标、非 hold 工单不受影响）及返工候选读取。

验证：`node --test lib/live/report-format.test.js lib/live/workflow-run.test.js` 103/103；全量 `node --test lib/live/*.test.js` 2180/2180；`node --test scripts/release.test.mjs` 12/12。
