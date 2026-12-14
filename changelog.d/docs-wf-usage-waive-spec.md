---
type: docs
title: 增加工作流用量豁免人工收口验收规格
---
背景：未上报用量的 worker 尝试会让工作流预算保守冻结，目前只能手工改 `workflow/<goalId>/state.json` 解除，缺少可审计的面板动作。

修改点：新增 `docs/specs/use-cases/wf-usage-waive.md`，定义 UC-WF-USAGE-WAIVE 与三条单测 AC（豁免留痕、校验与幂等、恢复推进且只豁免指定尝试）。

验证：表格字段与证据类型符合 `lib/live/specs.js` 解析要求；CI `test (22)` / `test (24)` 执行文档与全量闸门。
