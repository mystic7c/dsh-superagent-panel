---
type: docs
title: 增加引擎状态与自检投影说明双语化验收规格
---
背景：动作错误和路由错误已双语化，但 `lib/live/engine.js` 的状态详情、自检、readiness、列表过滤原因等非动作说明字段仍只有中文，且客户端投影会丢弃部分 twin（`sourceStatuses` 丢 `detailI18n`、`backendStateOf` 丢 `reasonI18n`），英文界面显示中文。

修改点：新增 `docs/specs/use-cases/i18n-engine-status.md`，定义 UC-I18N-ENGINE-STATUS 与三条单测 AC（Host 说明双发与投影透传、客户端字典与英文渲染、盘点回归文档）。

验证：表格字段与证据类型符合 `lib/live/specs.js` 解析要求；CI 执行文档与全量闸门。
