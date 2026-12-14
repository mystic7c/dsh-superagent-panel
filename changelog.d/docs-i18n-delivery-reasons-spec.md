---
type: docs
title: 增加交付与投递程序原因双语化验收规格
---
背景：工作流节点原因已按「原文 + 稳定 code」双发，但 `executor.js` 的交付持有/闸门文案与 `engine.js` 的投递/执行错误仍只有中文，英文界面只能回退中文显示。

修改点：新增 `docs/specs/use-cases/i18n-delivery-reasons.md`，定义 UC-I18N-DELIVERY-REASONS 与三条单测 AC（Host 程序原因双发、客户端字典与英文渲染、盘点回归文档）。

验证：表格字段与证据类型符合 `lib/live/specs.js` 解析要求；CI 执行文档与全量闸门。
