---
type: docs
title: 增加工作流用量豁免健壮性验收规格
---
背景：`WorkflowStore.waiveAttemptUsage` 省略 actor 会写入 `actor: null`，重载后结构校验会把台账判为 blocked。

修改点：新增 `docs/specs/use-cases/wf-waive-hardening.md`，定义 UC-WF-WAIVE-HARDEN 与三条单测 AC（store 层拒绝无效 actor、动作路径服务端注入回归、结构校验与旧台账兼容）。

验证：表格字段与证据类型符合 `lib/live/specs.js` 解析要求；CI `test (22)` / `test (24)` 执行文档与全量闸门。
