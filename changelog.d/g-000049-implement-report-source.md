---
type: fix
title: 工作流节点从操作台账读取完整运行报告
---
背景：AP 导入目标 G-000049 实跑中，实施工单停在 workflow-held（已冻结候选）后，控制器只从 engine.state.runs 的摘要索引行取 run.worker.text；索引行不保存 worker 正文，而变更类工单的 report 文本也不在 ticket.links，导致 method@1 报告被误判为「缺少结构化 JSON」，节点停在等待外部处理。

修改点：lib/live/workflow-run.js 的 latestRunOf 优先从已加载的 operations 台账（engine.operations.get(ticket.runId ?? ticket.workflowHold.runId)）读取完整运行记录，台账不可用或尚未落账时回退到索引行。lib/live/workflow-run.test.js 新增 1 条回归：摘要索引行 + operations 完整记录下 workflow-held 实施节点正确成功并推进 gates。

验证：node --test lib/live/workflow-run.test.js 100/100 通过；Host 全量单测 2173/2173、check:js、types、render-check、check-method 均通过。
