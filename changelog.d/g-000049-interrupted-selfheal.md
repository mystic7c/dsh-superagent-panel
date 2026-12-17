---
type: fix
title: 可恢复等待的工作流节点在工单随后交付后自动推进
---
背景：AP 导入目标 G-000049 实跑时，插件重载与在飞的 draft-requirements 执行重叠：新引擎先 reconcile 把运行标成 interrupted，控制器把节点停在可恢复等待；同一张工单随后仍正常交付报告并变为 closed，但 waiting-external 的 Bot 节点不会再被读取，目标只能靠人工重试节点才能继续。

修改点：lib/live/workflow-run.js 抽出 applyNodeOutcome；对停在 waiting-external 且 lastError.code=run-interrupted 的节点，若同一 ticketId 的工单已离开在飞状态，则按 nodeOutcomeOf 重新求值并推进（成功落工件、结算预留；失败按既有返工分类处理），不重开新尝试，原工单与 run 保留供审计。lib/live/workflow-run.test.js 新增 1 条回归。

验证：node --test lib/live/workflow-run.test.js 100/100 通过；Host 全量单测、check:js、types、render-check、check-method 均通过。
