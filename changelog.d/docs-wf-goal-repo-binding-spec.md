---
type: docs
title: 增加工作流派单仓库与分支归属验收规格
---
背景：工作流目标派发的工单可能因 `goal.repoId` 缺失回落到默认仓库，工单分支元数据也取自顶层旧默认而非所选仓库。

修改点：新增 `docs/specs/use-cases/wf-goal-repo-binding.md`，定义 UC-WF-GOAL-REPO 与三条单测 AC（仓库继承、显式仓库不静默回落、分支元数据取自所选仓库）。

验证：表格字段与证据类型符合 `lib/live/specs.js` 解析要求；CI `test (22)` / `test (24)` 执行文档与全量闸门。
