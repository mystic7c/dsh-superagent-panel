---
type: fix
title: 收口真实执行器派发后失败并保护未知退出占用
---
背景：G-000094 复验发现真实执行器已在 Operations 与状态索引创建 running Run 后，现场归属申请或执行桥持久化失败会绕过旧收口，残留 running Run/Ticket/预留不一致；同时旧现场清理仅凭 dryRun、ticket.runId 为空和 queued 停止就认定占位 Run 未启动，忽略 Worker Session、执行证据或退出未确认，导致占用被错误释放并允许新 Run 接手。

修改点：将执行器 try 提前覆盖 Run 初始化、执行桥持久化、现场归属与 Worker 全阶段，以 dispatchStarted 区分真正进入执行；派发异常收口 Run 为 failed、Ticket 为 failed/dispatch_failed 并清理 autoRetry/stopRequested，保留现场 release/markUnknown、预算/意图结算，工作流同步释放预留并落节点不可重试错误。新增执行证据与未知退出判定：有 Worker Session、步骤/报告证据、exitConfirmed=false、unknown/lost 或不可恢复中断时保留 unknown 占用；重试与自动派发扫描 Operations+state 的全部历史 Run，要求 ticket.links.runChecks 确认原退出后才允许新 Run；acknowledgeInterruptedRun 支持按 run.ticketId 核对。明确 exitConfirmed=true 的历史已结算 Run 不误判。E2E 存量恢复改为先确认退出并提交带快照的 workflow.reconcile-run 再释放槽位重试。

验证：`npm run gates` 全 15 项通过；Host 全量 2606/2606；workflow-e2e 3/3（新目标、存量恢复、真实执行器 Run 后归属失败重启不重派），使用真实 Engine、执行桥、岗位实例管理、现场归属、工作流台账与临时 Git 仓库/bare 远端，仅 Worker 报告与 GitLab API 为夹具；新增真实执行器持久化 Run 后 site claim 失败、dryRun 占位含 Worker Session/证据/退出未确认拒绝重试、Legacy 空 runId queued stop 未确认退出拒绝重试、核对 runChecks 后放行及重启恢复反例。核查 Desktop 实际配置为 1.8.8-2，dsh-superagent-panel 仓库 workflow 开启但 coordination 缺省关闭，未修改 Desktop 或 G-000094 真实现场。
