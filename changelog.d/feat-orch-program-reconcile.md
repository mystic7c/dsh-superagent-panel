---
type: feat
title: 未知程序槽位提供人工核对入口并补真实强杀反例
---
背景：P0 停止与执行许可要求未知程序槽位可人工核对。工作流 `deliver/pr-ready/await-deploy/full-verify` 程序节点预留 `kind:'program'` 槽位后，若进程中断，接管会把遗留预留转为 `unknown` 并继续占用并发池、以 `workflow.program-reconcile` 阻止自动重放；此前没有让操作者查看外部事实后解除占用的入口，节点会一直停在等待。

修改点：`lib/live/workflow-store.js` 新增 `reconcileProgramSlot`，仅允许核对 `unknown` 状态的程序槽位：按 `consumed`（确认外部动作已发生）或 `released`（确认未发生、可安全重放）结算，写入 `programReconciliation`（决定引用、结论、操作者、时间、原因），同一决定引用幂等、另一决定拒绝，`reserved` 槽位须正常结算，过期快照拒绝；停在 `workflow.program-reconcile` 的节点回到 `pending` 并清除错误、台账 `waiting` 回到 `active`；槽位重新武装时清除上一轮核对标记。`lib/live/goals.js` 新增 `reconcileWorkflowProgramSlot`（`slotId`/`outcome`/`reason`/`requestId` 校验、不可变决定记录 `program-slot-reconcile` 与原件索引、请求幂等/冲突、目标与台账状态守卫、槽位快照变化检测），`lib/live/engine.js` 新增 `workflow.reconcile-program` 动作并注入服务端操作者。`client/src/cockpit.js` 在验证台账列出未知程序槽位并提供「核对程序槽位」确认弹窗（结论选择、必填依据、取消不发请求、失败保留输入与 requestId 重试、回执展示），`client/src/i18n.js` 与中英文案同步并重建客户端产物。

验证：新增台账层核对语义/幂等/快照/放回节点单测、真实子进程 SIGKILL 强杀预留程序槽位后接管转 `unknown` 占池并可核对的回归、程序节点核对后重新武装并成功交付的 workflow-run 回归、`workflow.reconcile-program` 动作的输入校验/服务端操作者/幂等冲突/状态守卫/决定原件回读回归、API 路由 4xx 双语 code 回归，以及 jsdom 渲染 12 项核对区块/对话框/双语/回执断言。Host 2240/2240、发布工具 12/12、渲染 792 项通过（另跳过 1 项 UAT 归属夹具），完整 gates 通过。未做真实 Host 停止/重启组合、长期服务或真实外部平台副作用唯一性验证。
