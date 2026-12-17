---
type: feat
title: 工作流节点经目标协同岗位实例派单执行，计划任务与节点互链去重
---
背景：工作流节点建单只走旧 Bot 库，不带协同与岗位实例关联；执行器只对带 `ticket.collaboration.instanceId` 的工单构造虚拟 Bot，缺少只读执行约束、运行次数预算与实例运行回写；协同计划任务与工作流节点互不关联，自动派单会提前给节点任务建单导致重复工单或绕过工作流控制。

修改点：新增 `lib/live/collab-exec.js`，提供按（协同，任务）串行的互斥锁、节点↔任务匹配（`nodeId` > `taskRole` > 岗位映射）、可用岗位实例选择、节点协同解析、任务与工单双向链接及采纳幂等；`lib/live/workflow-run.js` 在目标有活跃协同且未显式指定旧 Bot 时按岗位实例派单，写入 `ticket.collaboration`（collaborationId/planId/taskId/instanceId/roleId/roleVersion/instanceTaskId/nodeId）并关联实例任务，缺实例/岗位停用明确进入等待改派；`lib/live/dispatch.js` 识别协同实例虚拟 Bot `instance:<id>`，跳过旧 Bot 仓库候选范围过滤；`lib/live/coordination.js`、`lib/live/coordination-run.js` 与 `lib/live/engine.js` 支持计划任务 `nodeId`/`taskRole` 字段与双向查询 `taskLinks`，`autoDispatchCollaborationTasks` 跳过已映射工作流节点的任务，`dispatchCollaborationTask` 在同一锁内拒绝绕过工作流单独建单；`lib/live/executor.js` 与 `lib/live/worker.js` 为协同调查/审阅岗位开启只读工具拒绝（保留 `checkDeliverable` 硬闸门），启动前检查 `maxTokens` 与 `maxRuns`，统一结算实际 tokens 与 `runs: 1` 并回写实例运行记录、实例任务状态与计划任务状态；`client/src/i18n.js` 补两条新错误码中英文词条并重建 `client/index.js`；补充 coordination、workflow-run、dispatch、executor、worker 测试。

验证：`node --test lib/live/*.test.js` 2138/2138 通过；`node scripts/check-keys.mjs`、`node --check index.js`、`node scripts/build-client.mjs --check`、`npm run types`、`npm run check:js`、`node scripts/check-method.mjs`、`node scripts/render-check.mjs` 通过；`node --test scripts/release.test.mjs` 12/12 通过。
