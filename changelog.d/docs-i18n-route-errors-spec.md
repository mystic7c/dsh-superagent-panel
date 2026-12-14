---
type: docs
title: 增加路由内联程序错误双语化验收规格
---
背景：`lib/live/goals.js` 等核心原因已双语化，但 `index.js` 路由内联 `ActionError`/响应错误（执行器未启用、参数校验、未知待办/通知/信号/运行、配置保存等）仍只有中文。

修改点：新增 `docs/specs/use-cases/i18n-route-errors.md`，定义 UC-I18N-ROUTE-ERRORS 与三条单测 AC（Host 路由错误双发与透传、客户端字典与渲染、盘点回归文档）。

验证：表格字段与证据类型符合 `lib/live/specs.js` 解析要求；CI 执行文档与全量闸门。
