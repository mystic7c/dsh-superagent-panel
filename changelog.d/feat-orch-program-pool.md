---
type: feat
title: 工作流外部程序节点纳入统一并发池且不占模型预算
---
背景：P0 停止与执行许可要求独立派发的程序活动也计入并发边界。工作流 `deliver/pr-ready/await-deploy/full-verify` 节点会执行发布、远端查询/合并或全范围验证命令，此前不占 Host 并发池，可能与协同/成员/工作流 Agent 运行同时超限。

修改点：`lib/live/workflow-store.js` 新增 `reserveProgramSlot`/`settleProgramSlot`，以 `kind:'program'` 预留占池槽位，不计 `agentRuns`、不占 token 余额、不进入用量豁免列表；显式重试可重新武装 consumed/released 槽位，未知槽位拒绝自动重放；接管工作流目录时遗留程序预留转 `unknown` 并继续占池。`lib/live/workflow-run.js` 仅让执行外部/命令活动的程序节点在统一池锁内准入，池满时停在 pending 并保留 `workflow.pool-full` 原因，成功/等待后结算槽位，异常保留 unknown 并在后续 tick 以 `workflow.program-reconcile` 停下等待核对；纯台账/缓存投影不占池。补中英文原因词条并重建客户端产物。

验证：新增程序槽位预算隔离/接管转 unknown/占池反例、池满时交付程序节点不发布且释放后成功反例、遗留 unknown 程序槽位阻止自动重放反例，修复前失败、修复后通过。Host 2236/2236、发布工具 12/12、渲染 780 项通过（另跳过 1 项 UAT 归属夹具），完整 gates 通过；未做真实强杀、跨进程接管联调或浏览器实测。
