---
type: docs
title: 增加 Claude CLI 用量上报验收规格
---
背景：`parseClaudeStream` 不读取 Claude CLI `result` 事件的 usage，Claude 后端 worker 节点因此永远不上报用量，触发 token 保守冻结。

修改点：新增 `docs/specs/use-cases/wf-claude-usage.md`，定义 UC-WF-CLAUDE-USAGE 与三条单测 AC（流解析归一化、CLI worker 透传、执行器结算与未知语义）。

验证：表格字段与证据类型符合 `lib/live/specs.js` 解析要求；CI `test (22)` / `test (24)` 执行文档与全量闸门。
