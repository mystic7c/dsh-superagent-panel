---
type: feat
title: 工作流用量未知保守冻结支持可审计人工豁免
---
背景：`lib/live/workflow-store.js` 对未上报 usage 的已消费/未知预留保守冻结 token 预算，此前只能人工修改 `state.json` 才能继续派单。现新增可审计的 `workflow.waive-usage` 目标动作，由操作者显式豁免指定未上报预留，保留未上报事实，不伪造 0 用量。

修改点：`lib/live/workflow-store.js` 为预留增加可选 `usageWaiver` 留痕（决策记录 id、操作者、时间、原因），新增 `waiveAttemptUsage` 与 `usageSnapshotOf`，同 decisionRef 幂等、不同 decisionRef 冲突、快照变化拒绝，清理持久化 `budget.accountingHolds` 中该 id 而拒绝进程内未落账 hold，并在全部未知用量消除后恢复因 token 预算等待的工作流状态；`tokenBudgetOf` 仅排除已豁免预留，原 `state`/`tokens`/`usageReported` 与预算计数不变，`workflowStructureProblem` 校验可选 `usageWaiver`。`lib/live/goals.js` 新增 `waiveWorkflowUsage`：校验 400/404/409，拒绝不改台账；通过服务端 actor 追加不可变 `decision:'usage-waiver'` 决定记录与预留快照，相同 requestId 内容冲突 409、已应用则重放返回同一记录 id 与 `replayed:true`，记录已写台账未应用时收敛，返回包含 record/receipt/reservation/budget/workflow 的回执。`lib/live/engine.js` 的 `goalAction` 分发 `workflow.waive-usage`，检查活跃工作流目标并注入 `this.goalActor()`，忽略请求体 actor。补 `lib/live/workflow-store.test.js`、`lib/live/goals.test.js`、`lib/live/workflow-run.test.js`、`lib/live/engine-goals.test.js` 覆盖 AC-WF-USAGE-WAIVE-01/02/03、非法输入、幂等重放、多操作者留痕、持久化重载与 AC-033 保守冻结回归。

验证：`node --test lib/store.test.js lib/live/*.test.js`（1871/1871）；`node --test scripts/release.test.mjs`（12/12）；`node --test lib/store.test.js lib/live/workflow-store.test.js lib/live/goals.test.js lib/live/engine-goals.test.js lib/live/workflow-run.test.js`（373/373）；`node --check index.js`、`npm run types`、`npm run check:js`、`node scripts/build-client.mjs --check`、`node scripts/check-keys.mjs`、`node scripts/render-check.mjs`（600/600）均通过。
