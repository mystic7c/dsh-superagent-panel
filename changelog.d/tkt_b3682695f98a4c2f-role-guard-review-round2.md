---
type: fix
title: 补齐只读岗位守卫的自由文本/修订判定、人工确认复算与改派入口语义
---
背景：第二轮复核发现只读守卫会把常见自由文本写任务与结构化 report 中的写描述静默放行，ticket.revisions/answers/workflowBrief 进入 worker 输入却未纳入守卫快照与确认清洗范围，人工确认未按当前冻结说明复算快照，工作流确认缺少岗位快照校验，中性岗位写任务被放行且改派范围/目标过滤语义不一致，确认回执读取的忽略冲突点位置有误。

修改点：`lib/live/role-guard.js` 扩展中英文写指令模式（补上/修复问题/合计行等）并把 revisions/answers/workflowBrief 纳入任务输入与快照摘要，新增共享 `ticketGuardInputsFromTicket`，中性岗位遇写任务不再放行；`lib/live/executor.js`、`lib/live/engine.js`、`lib/live/workflow-run.js` 统一使用完整快照字段，工单/协同/工作流确认按当前冻结 effectiveBrief 与输入重算 digest 并校验岗位快照，修订或岗位变化后返回 409，工单改派读取 `collaboration.collaborationId`，协同交付按完整可写语义判定，确认后清洗 revisions/answers/workflowBrief 再交给 worker；`engine.instancesView` 附加 writable 标记；客户端 `RoleGuardPanel` 按完整可写语义过滤改派目标并优先使用服务端 writable 标记，确认回执从 guard.ignoredConflictPoints 读取，已重建 `client/index.js`。

验证：`node --test lib/live/role-guard.test.js` 15/15；`node scripts/render-check.mjs` 新增中性/只读约束目标过滤与回执断言；其余闸门结果见工单报告。
