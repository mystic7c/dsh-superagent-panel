---
type: fix
title: 修复并发兼容推进重复发布、Run 归属校验与工单失败预留不结算
---

背景：代码审查复现三个问题：并发调用旧工作流兼容 `advanceLegacy` 会重复发布同一外部动作，且执行前未持久化预留/重启可能重放；兼容预算结算读取 Run 用量时未校验目标、工单、节点与运行身份，可能跨工单归属或重复计量；工单明确失败后尝试预留仍停在 `reserved`，成功、失败、未启动与退出未知缺少统一结算规则。

修改点：`lib/live/workflow-store.js` 新增内嵌与兼容共用的业务约束 `runUsageTokensOf`、`runOwnershipProblem`、`ticketConfirmedNotStarted`、`settlementOutcomeOfTicket` 与 `bindAttemptInState`；`reserveAttemptInState`/`settleAttemptInState` 持久化并校验 goalId/nodeId/ticketId/runId 绑定，结算只对归属当前预留的 Run 计量一次（修复轮独立预留可共用同一 Run），`released` 重新武装重置运行绑定，跨工单/目标/节点引用返回 `owner-mismatch`/`duplicate-run`。`lib/live/workflow-run.js` 为每个台账串行化 `advanceWorkflow`，派单时绑定尝试工单并在结算时解析归属 Run（含校验操作台账 `ticketId`）；成功、失败、确认未启动、退出未知与交接等待统一按共享规则结算，归属不符时保留节点停车等待核对且不采纳外部用量。`lib/live/executor.js` 在工作流尝试（含修复轮）预留与结算携带目标/工单/节点/Run 身份。`lib/orchestration/legacy-runtime.js` 为运行副本的全部写入口加入可重入互斥队列；程序节点调用外部钩子前先持久化节点 `running`、意图与程序槽位预留，重启恢复把遗留 `reserved` 程序槽位转 `unknown` 并停在 `workflow.program-reconcile`，不自动重放；Bot 派发/结算复用共享身份与结算约束，旧执行器异常记 `unknown` 并停车待核对，退出未知/未启动/成功/失败统一结算并在台账记录 `run-owner-mismatch`、`legacy-executor-unconfirmed` 状态，忽略工单记录 `fromStatus` 以识别排队期未启动。`lib/live/shared-constraints.test.js` 补齐双模式并发、Run 归属/重复计量、四类结算规则与异常/重启/幂等反例。

验证：先补失败反例确认修复前失败（内嵌并发发布 2 次、预留缺少 `runId` 绑定、内嵌与兼容显式失败后预留仍为 `reserved`），修复后 `lib/live/shared-constraints.test.js` 9/9 通过；Host 2311/2311、发布工具 12/12、渲染 792 项通过（另跳过 1 项 UAT 归属夹具），完整 gates 通过。均为本地夹具与独立目录自动化，不代表真实业务验收或真实服务重启/UAT。仍未完成：旧兼容 HTTP/动作白名单尚未开放程序槽位人工核对入口，旧执行器真实进程用量上报、真实服务重启与未确认退出组合、真实业务产物与业务 UAT 待验。
