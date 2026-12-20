---
type: fix
title: 整合子候选权威工单校验改为 fail-closed 并补反例测试
---
背景：G-000087 第 8 轮复核指出 `_integrationChildCheck` 对权威工单的校验 fail-open：工单 `id`/`goalId`/`workflow.goalId`/`workflow.nodeId` 缺失时被放行，也未核对 `workflow.nodeId` 是否对应实施节点，导致被篡改或伪造来源的子候选可通过准入。

修改点：
- `lib/live/goals.js`：`_integrationChildCheck` 强制目标 id、实施节点存在，且 `ticket.id===ticketId`、`ticket.goalId===goalId`、`ticket.workflow.goalId===goalId`、`ticket.workflow.nodeId===实施节点 id`；任一缺失或不一致返回 `integration.child-source-unknown`。
- `lib/live/integration-evidence.test.js`：补 `id`/`goalId`/`workflow`/`workflow.goalId`/`nodeId` 缺失、错配及实施节点缺失的反例断言。
- `docs/pages.md`：文档明确权威工单字段的 fail-closed 规则。

验证：新增反例在修复前 Red（`node --test lib/live/integration-evidence.test.js` 退出 1，输出见 `/tmp/tkt_a68df5fd0b5648c4-red.log`）；修复后 `node --test lib/live/integration-evidence.test.js lib/live/candidate-integration.test.js` 18/18 通过，`node --test lib/live/i18n-engine-status.test.js` 5/5 通过。
