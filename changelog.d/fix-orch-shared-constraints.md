---
type: fix
title: 修复目标读权限、兼容工作流预算/父节点交接与程序槽位重复预留
---

背景：已复现四个越权/绕过问题：独立内核迁移后未加载迁移快照/运行副本中的目标读权限，未授权 Peer 仍可读取目标；旧工作流兼容执行自行实现预算检查而漏掉 `agentRuns`/`tokens` 限制，额度为零仍可启动执行；兼容路径在节点完成时未复用父节点协同交接门禁，子协同未验收时父节点仍可成功；程序槽位被人工核对为 `consumed`（确认外部动作已发生）后，同一动作键仍可重新预留，存在重复执行风险。

修改点：`lib/live/goal-access.js` 统一解析内嵌根目录与独立内核迁移快照/运行副本中的 `goal-access.json`，并在独立模式下从 `legacy/runtime/state` 或 `legacy/state` 的旧工单/Run 解析目标归属，缺策略保留原认证边界、坏策略失败关闭；`canCancelRequiredTask` 复用同一策略解析。`lib/live/workflow-store.js` 抽出内嵌与兼容路径共用的纯约束 `planIntentionInState`、`reserveAttemptInState`、`settleAttemptInState`、`reserveProgramSlotInState`、`settleProgramSlotInState`：`reserveProgramSlotInState` 对已由人工核对为 `consumed` 的槽位拒绝重新武装（`released` 可按规则重新武装），`workflow-run.js` 将拒绝映射为 `workflow.program-consumed` 并停回节点，重读循环跳过被阻止的程序节点；`legacy-runtime.js` 的 Bot 派发改用共享意图/尝试预留与结算（含未上报用量保守冻结），程序节点改用共享程序槽位预留/结算，并新增 `workflow.program-consumed` 中英文案（重建客户端）。`legacy-runtime.js` 复用 `collaborationHandoffForNode` 与运行副本 `CoordinationStore`：父节点工单完成后须等绑定协同验收并输出交接包，协同台账不可读时阻断，支持停留在等待后重试恢复。新增 `lib/live/shared-constraints.test.js` 以同一场景驱动内嵌与独立两种模式（正常、异常/拒绝、重启/重开、幂等），并补旧 HTTP 插件路由的授权/撤权/重启回归。

验证：新增 `lib/live/shared-constraints.test.js` 5 项（目标读权限、预算零额度与未上报用量、正常预算计数/重开幂等、父节点交接等待/验收/损坏/重启、程序槽位 consumed 核对拒绝/正常路径/重启），`lib/live/legacy-http-write.test.js` 增 1 项（迁移目录插件路由未授权 Peer、撤权、坏策略与重启），更新 `lib/live/workflow-store.test.js` 与旧兼容测试夹具记录上报用量。Host 2307/2307、发布工具 12/12、渲染 792 项通过（另跳过 1 项 UAT 归属夹具），完整 gates 通过。仍未完成：独立内核授权变更入口与真实服务重启、真实业务后端/产物与业务验收；旧 HTTP 其余写路由仍待接。
