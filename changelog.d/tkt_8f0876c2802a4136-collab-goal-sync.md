---
type: feat
title: 目标协同事件唤醒与目标收口：工作流节点事件入队、协调者受控唤醒与目标完成/停止联动
---
背景：工作流节点成功、失败、交付与目标终态不会进入目标协同队列，协调者无法被受控唤醒或失败重排；目标完成时不会生成/验收结论包关闭协同，停止时也不会暂停保留现场；目标工作区与协同视图缺少协调者运行状态、token 用量、成员任务与近期事件/结论展示。

修改点：`lib/live/collab-exec.js` 新增工作流节点快照与事件桥接（`workflow.node.succeeded/failed/waiting-human/waiting-external`、`workflow.delivery`，`mergeKey` 含节点/状态/iteration/attempt，等待事件仅审计不唤醒），关联任务统一经 `engine.updateCollaborationTask()` 同步成员实例任务、后继任务就绪、task.* 事件与自动派单；`lib/live/workflow-run.js` 在 `advanceWorkflow()` 首尾比较节点状态并在 finally 中调用桥接，且对会立即被 `applyRework`/返工重置或建单失败改回的节点失败路径记录失败快照（失败不阻断主流程）；`lib/live/coordination.js` 的 `recordEvent` 支持 `pending:false`；`lib/live/engine.js` 新增幂等 `syncGoalCollaborationTerminal()`（done 时记录 `workflow.goal.completed`、按策略自动验收已有 submitted 结论、提交/自动验收结论并关闭协同，无已采纳计划或任务未收尾时保留待处理；blocked 时记录 `workflow.goal.blocked` 并暂停协同保留现场、不自动验收；stopped 时暂停协同保留现场，resume 时恢复），接入 `goal.stop`/`goal.close`/`ac.confirm`/`workflow.accept` 与 `goalTick` 兜底，自动唤醒检查预算上限并扩展 `_goalCollaborationSummary()`/`_coordView()` 的 budget、协调者运行、成员任务与近期事件/结论；客户端 `client/src/coordination.js`、`client/src/cockpit.js`、`client/src/style.js` 展示运行状态（含 succeeded 映射）、用量/预算、事件、结论与成员任务并补齐中英词条，旧数据/旧 Host 安全回退；新增 `lib/live/collab-goal-sync.test.js`（含 `advanceWorkflow()` 真实入口失败返工路径与目标阻塞路径），扩展 `scripts/render-check.mjs` 断言并重建 `client/index.js`。

验证：`node --check index.js`、`node scripts/build-client.mjs --check`、`node scripts/check-keys.mjs`、`npm run check:js`、`node scripts/render-check.mjs`、`node --test lib/live/*.test.js` 通过（含新增 `collab-goal-sync.test.js` 7/7）。
