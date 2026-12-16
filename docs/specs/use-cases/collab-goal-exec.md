# 目标推进接入协同：工作流节点经岗位实例执行

## 背景

当前工作流节点建单只带 node.botId 走旧 Bot 库，resolveNodeDispatch 只查 repo.bots 与 worker-bots，执行器只有在 ticket.collaboration.instanceId 存在时才使用实例有效说明/后端/模型；dispatchCollaborationTask 建的工单不关联工作流节点。本规格要求先按当前代码查证卡点，再实现工作流节点经目标协同的岗位实例派单执行，并保持旧目标兼容。

## UC-COLLAB-GOAL-EXEC 工作流节点经岗位实例执行

| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |
| --- | --- | --- | --- | --- | --- |
| AC-COLLAB-GOAL-EXEC-01 | 节点派单选择匹配岗位实例 | 工作流节点派发工单且目标有活跃协同与匹配岗位实例；无匹配实例、实例不可用或旧目标 | 调整 workflow-run 节点派单与 dispatch 解析：按角色映射在目标协同的活跃实例中选择可用实例（岗位 active、实例可用、职责匹配、范围属本目标协同；仓库显式 nodeBots/stageBots 可作为覆盖或兼容优先项）；把 collaboration、instanceId、roleId、roleVersion 与 task 关联写入 ticket.collaboration；无匹配实例或实例不可用时按明确策略等待改派或回退旧 Bot，不静默错派 | 有匹配实例的节点工单带正确 ticket.collaboration 且执行使用该实例有效说明、后端与模型；审阅节点只匹配审阅岗；不可用或停用有明确等待/回退与原因；旧目标无协同行为不变；新增 dispatch、workflow-run 与 executor 测试 | 契约 |
| AC-COLLAB-GOAL-EXEC-02 | 实例执行与预算打通 | 实例工单实际运行 worker | 执行器确保实例工单使用实例冻结有效说明与角色约束（调查/审阅只读等）、实例后端与模型，并将运行写入实例任务与协同预算；协同 token 预算与执行器预算/并发结算打通，超限或耗尽时明确停车不静默超支 | worker brief 含实例职责、规范、数据范围与任务信息；预算限制与用量回写生效；注入 worker 测试覆盖虚拟 Bot 选择、只读约束与预算耗尽路径 | 单测 |
| AC-COLLAB-GOAL-EXEC-03 | 计划任务与工作流节点关联去重 | 协调者计划任务与工作流节点同时存在同一目标 | 实现计划任务与工作流节点关联：任务可声明 nodeId 或 taskRole 或按角色映射关联节点；采纳计划创建/复用的实例为节点派单提供候选；节点已建工单与计划任务互链且不重复建单，任务状态随工单同步；幂等 | 同一目标同一节点或任务不出现重复工单；任务与工单及节点可双向查询；采纳与状态同步幂等；新增测试覆盖 | 契约 |
| AC-COLLAB-GOAL-EXEC-04 | 回归与文档 | 完成上述改动后 | 补 changelog.d 碎片说明背景、修改点与验证数字；重建 client/index.js；运行完整检查 | 既有 dispatch/executor/workflow-run/roles 测试通过；新增测试通过；`node --test lib/live/*.test.js`、`node scripts/check-keys.mjs`、`node scripts/build-client.mjs --check`、`node scripts/render-check.mjs`、`node scripts/gates.mjs` 通过；不升版本、不改 CHANGELOG | 单测 |
