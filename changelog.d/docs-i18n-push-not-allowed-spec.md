---
type: docs
title: 增加 executor.push-not-allowed 词条对齐验收规格
---
背景：G-000015 记录既有 twin `executor.push-not-allowed` 英文/中文词条短句与 Host 长句不一致，保留为风险。本规格有意修正这一条，使译文完整对应 Host 原文三段信息。

修改点：新增 `docs/specs/use-cases/i18n-push-not-allowed.md`，定义 UC-I18N-PUSH-NOT-ALLOWED 与三条单测 AC（词条对齐、渲染断言、回归文档）。

验证：表格字段与证据类型符合 `lib/live/specs.js` 解析要求；CI 执行文档与全量闸门。
