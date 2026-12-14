---
type: docs
title: 增加单条 AC 请求补证验收规格
---
背景：产品设计把「补证」列为人对复核/验收的独立决定，但面板只有人工通过/不通过/撤回判定，没有可审计的 AC 补证请求。

修改点：新增 `docs/specs/use-cases/ui-ac-evidence-request.md`，定义 UC-UI-AC-EVIDENCE 与三条单测 AC（Host 补证动作与不可变记录、投影与客户端确认式入口、回归构建文档）。

验证：表格字段与证据类型符合 `lib/live/specs.js` 解析要求；CI 执行文档与全量闸门。
