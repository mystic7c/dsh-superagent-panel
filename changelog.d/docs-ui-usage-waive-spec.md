---
type: docs
title: 增加面板内豁免未上报用量验收规格
---
背景：`workflow.waive-usage` 已可用，但目标投影不暴露待豁免预留、面板也没有入口，操作者仍需调用 API 或脚本解除 token 保守冻结。

修改点：新增 `docs/specs/use-cases/ui-usage-waive.md`，定义 UC-UI-USAGE-WAIVE 与三条单测 AC（投影暴露待豁免预留、确认式豁免入口、回归与构建同步）。

验证：表格字段与证据类型符合 `lib/live/specs.js` 解析要求；CI 执行文档与全量闸门。
