---
type: docs
title: 增加 i18n 词条覆盖守护验收规格
---
背景：`scripts/check-keys.mjs` 的 Host reason code 盘点只统计 430 个 `reason.*` 词条，未覆盖 G-000018 新增的 `status.*` 等程序 twin code，新增 code 词条缺失或占位符不一致无法在本地/CI 闸门被拦住。

修改点：新增 `docs/specs/use-cases/i18n-coverage-guard.md`，定义 UC-I18N-COVERAGE-GUARD 与三条单测 AC（全量 Host code 盘点与占位符校验、既有检查不回退、回归文档）。

验证：表格字段与证据类型符合 `lib/live/specs.js` 解析要求；CI 执行文档与全量闸门。
