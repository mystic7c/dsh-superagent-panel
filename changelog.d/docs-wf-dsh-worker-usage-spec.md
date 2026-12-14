---
type: docs
title: 增加 DSH 进程内工作器用量上报验收规格
---
背景：DSH 后端 worker 不汇总 `assistant/message` 的 `usage`，导致每次结算后工作流因未上报用量触发 token 保守冻结。

修改点：新增 `docs/specs/use-cases/wf-dsh-worker-usage.md`，定义 UC-WF-DSH-USAGE 与三条单测 AC（用量聚合归一化、执行器记账结算、回归与文档）。

验证：表格字段与证据类型符合 `lib/live/specs.js` 解析要求；CI 执行文档与全量闸门。
