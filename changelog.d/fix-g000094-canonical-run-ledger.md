---
type: fix
title: 以完整 Operations 台账保护未知退出占用
---
背景：G-000094 复验发现 `state.runs`/`doc.runs` 只是 `summarizeRun` 精简索引，不保存 `interruption`、steps、trace 与完整 worker 细节。真实执行器收口 unknown 退出后，重启或对账写回精简索引会丢掉 `interruption.canResume=false`，配合 `ticket.runId` 为空与 queued 停止，现场归属、工作流结算或重试派发就可能把已启动 Run 误判为未启动并放行新 Run；发布 hold 续写与集成绑定写回精简行也会覆盖完整台账证据。

修改点：新增 `mergeRunLedgers`，以 Operations 完整记录覆盖同 id 精简索引并保留 legacy index-only 行；`runOf`/`runsOfTicket` 统一从完整台账读取，执行器历史退出保护、工作流 `latestRunOf`/`resolveTicketRun`、现场归属观察与 `retryTick` 重试/额度恢复全部改用权威 Run。`publishHeld` 从完整台账续写；`publishTicket` 与 `resumeInterruptedTicket` 扫描同 Ticket 全部 Run 并按退出证据拒绝；`bindIntegrationDelivery` 把绑定候选同步写回完整台账。

验证：`lib/live/operations.test.js` 覆盖完整台账赢过精简索引且保留旧索引行；`workflow-store.test.js` 覆盖精简索引缺 `interruption`、`ticket.runId` 为空时仍拒绝释放/重试；`workflow-e2e.test.js` 存量恢复现场构造完整 Running 记录 + 丢失 `interruption` 的精简索引，验证自动 tick 多次、显式执行、重启前后均保留 waiting-external/`run-interrupted` 与 unknown 预算占用、不新建 Run/Ticket，确认退出后才释放槽位并完成到 PR。`npm run gates` 全 15 项通过（278.6 秒），Host 全量 2608/2608、E2E 3/3；延续使用真实 Engine/执行桥/实例管理/站点归属/工作流台账 + 真实临时 Git 仓库，仅 Worker 报告和 GitLab API 为夹具；核查 Desktop 实际配置仍为 1.8.8-2 且 coordination 缺省关闭，未改 Desktop 或 G-000094 真实现场。
