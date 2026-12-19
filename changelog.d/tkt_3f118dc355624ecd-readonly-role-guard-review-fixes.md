---
type: fix
title: 收紧只读岗位守卫判定、快照绑定与人工确认/改派入口
---
背景：只读守卫复核发现正常只读任务会因只读约束被误拒、自由文本写任务在只读岗位被静默放行、未匹配语义未保守转人工审阅，且人工确认/改派缺少完整快照绑定、范围/仓库兼容校验与客户端弹窗交互；协同派发未始终使用实例冻结的 effectiveBrief。需要修复这些绕过与误拦，并补齐三入口与客户端渲染回归。

修改点：`lib/live/role-guard.js` 按冻结 effectiveBrief、结构化交付与明确写指令判定，区分拒绝/未决/需审阅，补全输入快照摘要与确认适用范围（结构化写任务与 needs_review 不可确认）；`lib/live/executor.js`、`lib/live/engine.js` 与 `lib/live/workflow-run.js` 三入口统一先守卫后资源预留，协同按实例冻结 effectiveBrief workType 判定，确认/改派绑定完整输入与岗位快照并校验目标启用、可写、范围与仓库兼容，工单与改派决定均支持幂等重放与陈旧快照 409；客户端 `RoleGuardPanel` 以弹窗展示确认范围/改派范围，提供键盘 Esc、焦点返回、禁用原因与中英文文案，并重建 `client/index.js`。

验证：`node --test lib/live/role-guard.test.js`（新增至 10 项，含执行器/工作流/协同三入口无工单、无 worker、无预算/名额副作用断言与冻结 brief 回归）；`node scripts/render-check.mjs` 新增只读守卫面板渲染与交互断言；全量闸门结果见工单报告。
