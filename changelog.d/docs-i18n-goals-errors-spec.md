---
type: docs
title: 增加目标动作程序错误双语化验收规格
---
背景：G-000015 只为 `goalError` 增加可选 twin 透传，`lib/live/goals.js` 其余程序性中文错误（目标 CRUD、轮次/阶段、预算、动作校验等）仍无稳定 code，英文界面只能回退中文。

修改点：新增 `docs/specs/use-cases/i18n-goals-errors.md`，定义 UC-I18N-GOALS-ERRORS 与三条单测 AC（Host 错误双发、客户端字典与渲染、盘点回归文档）。

验证：表格字段与证据类型符合 `lib/live/specs.js` 解析要求；CI 执行文档与全量闸门。
