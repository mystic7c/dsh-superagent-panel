# 目标推进接入协调者、岗位实例与协同

## 背景

当前版本目标推进只走工作流节点与旧 Bot 派单：`openGoal`/`goalTick` 不创建协同或协调者实例，`workflow-run.js` 节点建单只带 node.botId 且从不写 `ticket.collaboration`，`resolveNodeDispatch` 只查旧 Bot 库，`dispatchCollaborationTask` 建的工单不关联工作流节点；内置岗位只有协调/调查/审阅三类缺少实施岗，协同自动策略默认全关；协同与工作流双轨无事件/结论/收口桥接。本规格要求先按当前代码查证卡点，再实现目标推进对协同、协调者与岗位实例的实际使用，并保持旧目标与无协同配置的兼容。

## UC-COLLAB-GOAL-ATTACH 目标开启自动接入协同与协调者

| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |
| --- | --- | --- | --- | --- | --- |
| AC-COLLAB-GOAL-ATTACH-01 | 目标开启自动创建协同与协调者 | 开启带工作流或自主推进的目标；目标已有活跃协同；重复开启或恢复目标 | 在目标生命周期（openGoal 或目标 tick）为目标自动创建或复用协同，创建并激活内置协调岗实例绑定 goalId 与 collaborationId；按目标 autonomy 与仓库配置映射协同策略（autoStart、autoRun、autoAdopt initial/ordinary、autoDispatch、autoWake、autoAcceptConclusion，取更严格交集不静默放宽）；协调岗/模型不可用时预检阻断或明确等待并给诊断 | 新目标开启后存在 active 协同与绑定正确的协调者实例；同一目标重复开启或恢复不产生第二协同（幂等）；策略映射与更严格交集有测试；预检有阻断项诊断；旧目标与未启用该功能的仓库行为兼容 | 契约 |
| AC-COLLAB-GOAL-ATTACH-02 | 内置实施岗与节点角色映射 | 目标包含实现类节点（implement）以及调查、设计、复核节点 | 为岗位库补齐内置实施岗（workType development，含职责、规范、提示词、交付、数据范围与默认后端），并提供 taskRole 与 lifecycleStage 到岗位 workType/roleId 的稳定映射：draft-requirements、design-solution、investigate 对应调查岗，implement 对应实施岗，review-code 对应审阅岗；程序节点保持程序执行 | 内置岗位库含协调、调查、实施、审阅四类且版本固定；映射函数有单测覆盖未知角色回退与仓库显式覆盖；已有自定义岗位不被强制覆盖 | 单测 |
| AC-COLLAB-GOAL-ATTACH-03 | 目标投影与界面展示协同状态 | 打开目标工作区或确认卡查看协同、协调者、成员实例与策略 | goal 投影与 engine 目标视图增加 collaboration 摘要（协同 id 与状态、协调者实例与状态、policy、任务与实例计数、最近事件与结论）；目标工作区展示协同入口与协调者/成员摘要；补中英词条；无协同或无该字段的旧 Host 回退不崩 | 目标投影返回稳定 collaboration 字段，旧数据回退正常；界面可见协同与协调者状态并能跳转协同视图；中英词条齐全；API 与 render-check 断言通过 | 单测 |
| AC-COLLAB-GOAL-ATTACH-04 | 回归与文档 | 完成上述改动后 | 补 changelog.d 碎片说明背景、修改点与验证数字；重建 client/index.js；运行完整检查 | 既有 goals/engine/coordination 测试通过；新增测试通过；`node --test lib/live/*.test.js`、`node scripts/check-keys.mjs`、`node scripts/build-client.mjs --check`、`node scripts/render-check.mjs`、`node scripts/gates.mjs` 通过；不升版本、不改 CHANGELOG | 单测 |

## UC-COLLAB-GOAL-EXEC 工作流节点经岗位实例执行

| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |
| --- | --- | --- | --- | --- | --- |
| AC-COLLAB-GOAL-EXEC-01 | 节点派单选择匹配岗位实例 | 工作流节点派发工单且目标有活跃协同与匹配岗位实例；无匹配实例、实例不可用或旧目标 | 调整 workflow-run 节点派单与 dispatch 解析：按角色映射在目标协同的活跃实例中选择可用实例（岗位 active、实例可用、职责匹配、范围属本目标协同；仓库显式 nodeBots/stageBots 可作为覆盖或兼容优先项）；把 collaboration、instanceId、roleId、roleVersion 与 task 关联写入 ticket.collaboration；无匹配实例或实例不可用时按明确策略等待改派或回退旧 Bot，不静默错派 | 有匹配实例的节点工单带正确 ticket.collaboration 且执行使用该实例有效说明、后端与模型；审阅节点只匹配审阅岗；不可用或停用有明确等待/回退与原因；旧目标无协同行为不变；新增 dispatch、workflow-run 与 executor 测试 | 契约 |
| AC-COLLAB-GOAL-EXEC-02 | 实例执行与预算打通 | 实例工单实际运行 worker | 执行器确保实例工单使用实例冻结有效说明与角色约束（调查/审阅只读等）、实例后端与模型，并将运行写入实例任务与协同预算；协同 token 预算与执行器预算/并发结算打通，超限或耗尽时明确停车不静默超支 | worker brief 含实例职责、规范、数据范围与任务信息；预算限制与用量回写生效；注入 worker 测试覆盖虚拟 Bot 选择、只读约束与预算耗尽路径 | 单测 |
| AC-COLLAB-GOAL-EXEC-03 | 计划任务与工作流节点关联去重 | 协调者计划任务与工作流节点同时存在同一目标 | 实现计划任务与工作流节点关联：任务可声明 nodeId 或 taskRole 或按角色映射关联节点；采纳计划创建/复用的实例为节点派单提供候选；节点已建工单与计划任务互链且不重复建单，任务状态随工单同步；幂等 | 同一目标同一节点或任务不出现重复工单；任务与工单及节点可双向查询；采纳与状态同步幂等；新增测试覆盖 | 契约 |
| AC-COLLAB-GOAL-EXEC-04 | 回归与文档 | 完成上述改动后 | 补 changelog.d 碎片说明背景、修改点与验证数字；重建 client/index.js；运行完整检查 | 既有 dispatch/executor/workflow-run/roles 测试通过；新增测试通过；`node --test lib/live/*.test.js`、`node scripts/check-keys.mjs`、`node scripts/build-client.mjs --check`、`node scripts/render-check.mjs`、`node scripts/gates.mjs` 通过；不升版本、不改 CHANGELOG | 单测 |

## UC-COLLAB-GOAL-SYNC 事件唤醒、结论与目标收口

| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |
| --- | --- | --- | --- | --- | --- |
| AC-COLLAB-GOAL-SYNC-01 | 工作流事件进入协同并受控唤醒 | 节点成功、失败、需人决定、交付或目标完成；计划任务工单状态变化 | 在节点状态变化与工单状态变化时写入协同事件（带 mergeKey 合并）并同步任务状态；按策略 autoWake/autoRun 受控唤醒协调者（空闲不空转、单并发、预算与暂停检查），协调者输出 note/plan/conclusion 按现有解析与策略处理，失败重排队 | 工作流关键事件可追踪地进入协同并触发受控唤醒；空闲、预算不足或暂停时不唤醒；协调者输出落账正确；单测覆盖事件合并、唤醒条件与失败重排 | 契约 |
| AC-COLLAB-GOAL-SYNC-02 | 目标收口与协同结论关闭 | 目标完成收口、停止、失败，或协同提交结论包 | 目标完成时生成或提交关联结论包并可按策略自动验收关闭协同，保留完整记录；目标停止时暂停或保留协同现场；不替代目标原有验收与 AC 台账；重复触发幂等 | 目标完成后协同结论、状态与证据引用完整可查；停止目标不被误自动验收；重复收口幂等不改写历史；新增测试覆盖 | 单测 |
| AC-COLLAB-GOAL-SYNC-03 | 协调者运行与成员任务可追溯展示 | 查看协调者运行记录、事件、结论包与成员实例任务 | 目标工作区或协同视图展示协调者运行状态、token 用量、事件列表、结论包与成员实例任务关联；补中英词条；旧数据回退 | 页面能追溯协调者运行与成员实例任务状态；旧数据或缺失字段回退不崩；中英词条与 render-check 断言通过 | 单测 |
| AC-COLLAB-GOAL-SYNC-04 | 回归与文档 | 完成上述改动后 | 补 changelog.d 碎片说明背景、修改点与验证数字；重建 client/index.js；运行完整检查 | 既有 coordination/coordination-run/engine/render 测试通过；新增测试通过；`node --test lib/live/*.test.js`、`node scripts/check-keys.mjs`、`node scripts/build-client.mjs --check`、`node scripts/render-check.mjs`、`node scripts/gates.mjs` 通过；不升版本、不改 CHANGELOG | 单测 |
