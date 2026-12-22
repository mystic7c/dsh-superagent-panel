---
type: fix
title: 已停止目标的非终态工单统一收口并从队列投影隐藏
---
背景：D-06 中，目标叫停后 queued 工单会停在 ready + stop.confirmedAt，workflow-held 工单不会被收口，goalsView 队列也会继续显示已停止目标下的工单。

修改点：`stopOpenTickets` 按状态收口目标全部非终态工单：queued/ready/preparing 与 awaiting-answer/gate-blocked 等直接落终态 `stopped`（保留 stop 元数据、活动记录、worktree/PR 链接；等待回答的挂起 run 结算为 abandoned），working/running 的停止请求标记 terminal，执行器确认停止后落 `stopped` 而不是 `ready`，workflow-held 工单 retire 为 `superseded`；切换 `ticket-status` 把 `stopped` 归入 done，`ready + stop.confirmedAt` 旧现场在客户端显示为已停止。`goal.stop`/群「停」同步挂起工作流台账，`goal.resume`/改范围/开队列只恢复台账，不复活旧工单；`goalsView().queue` 补全 `superseded/stopped` 并按 `goal.stopped` 过滤；引擎加载/重启时对存量 stopped 目标幂等收口遗留工单。

验证：`npm run gates` 15/15 通过（283.1 秒），Host 全量回归 2635/2635；新增/更新 D-06 回归（engine-goals 3 项、executor terminal stop 1 项，goal-stop-reconciliation 与 goal-command-lifecycle 断言更新）；未在真实 Desktop 现场执行存量收口。
