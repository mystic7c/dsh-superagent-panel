---
type: fix
title: 工作流目标在确认被测版本前不再把人工 AC 列为待确认待办
---
背景：已确认契约但未绑定候选的工作流目标会把范围内全部未决人工 AC 当成 `needsHumanKind: ac-confirm`，在「需要你」工作台铺出上百条「审阅 AC」待办并提示去验收证据点击通过/不通过；但验收证据的按钮在候选未确认时是禁用的，后端 `ac.confirm` 也会 409 拒绝（`goals.workflow-target-unconfirmed-ac-record`），把人引到点不了的位置。

修改点：`lib/live/goals.js` 的 `project()` 对工作流目标只在 `contract.confirmedAt` 与 `contract.target` 都已确认、且无 `specDrift`/`readProblem` 时才把未决人工 AC 报为 `ac-confirm`；绑定候选前不再生成 `attention` 条目或 `ac.confirm` 动作。旧目标（无 `workflowRef`）行为不变；`docs/reference/goal-contract.md` 同步说明。

验证：`node --test lib/live/goals.test.js` 148/148；`node --test lib/live/goals-attention.test.js` 通过；`node --test lib/live/*.test.js` 2183/2183。
