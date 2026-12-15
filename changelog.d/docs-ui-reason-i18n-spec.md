---
type: docs
title: 增加原因文案双语补全验收规格
---
背景：面板剩余原因与摘要缺少英文字幕，需要可验证的验收条款驱动后续实现。

修改点：`docs/specs/use-cases/ui-reason-i18n.md` 定义 UC-UI-REASON 与三条 AC（workflow 原因/摘要、executor 与投递错误、key 覆盖与渲染回归）。

验证：规格表格字段与证据类型符合 `lib/live/specs.js` 解析要求；文档检查由 CI `test (22)` / `test (24)` 执行。
