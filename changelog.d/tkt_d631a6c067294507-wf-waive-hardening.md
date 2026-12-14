---
type: fix
title: 加固工作流豁免用量 store 层的操作者校验与台账兼容
---
背景：`WorkflowStore.waiveAttemptUsage` 此前不校验 `actor`，直接写入 `actor: actor ?? null`；缺失或非字符串操作者产生的豁免记录会让 `workflowStructureProblem` 在重载时判定结构损坏并进入只读 `blocked` 状态，台账不可用。

修改点：`lib/live/workflow-store.js` 抽取与结构校验一致的 `validWaiverActor`（非空且 trim 后非空的字符串，或非数组普通对象且至少一个值为非空字符串），在 `waiveAttemptUsage` 进入 `try`/`atomic` 前校验并抛出 `WorkflowStoreError(400)`，非法操作者（省略、undefined、null、空串/空白串、数字、布尔、数组、空对象及全空值对象）不改写 `usageWaiver`、预算、`accountingHolds` 或 state 文件字节，同 `decisionRef` 重放同样先被拒绝；合法对象与字符串 `actor` 保持调用方传入形态写入；`workflowStructureProblem` 复用同一判定，保持合法 `usageWaiver` 与历史无豁免台账可读、损坏仍判 blocked。`lib/live/engine-goals.test.js` 与 `lib/live/goals.test.js` 补充服务端注入操作者（含伪造 `actor` 被忽略、缺省 `actor` 回退、字符串归一化）、requestId 重放与 409 冲突、台账重载不 blocked 的回归断言；`lib/live/workflow-store.test.js` 补充 AC-WF-WAIVE-HARDEN-01/03 的拒绝字节不变、合法写入重载与三类台账结构断言。覆盖 UC-WF-WAIVE-HARDEN-01/02/03。

验证：`node --test lib/store.test.js lib/live/*.test.js`（1882/1882）；`node --test lib/live/workflow-store.test.js lib/live/goals.test.js lib/live/engine-goals.test.js lib/live/workflow-run.test.js`（384/384）；`node --test scripts/release.test.mjs`（12/12）；`node --check index.js`、`npm run types`、`npm run check:js`、`node scripts/build-client.mjs --check`、`node scripts/check-keys.mjs`、`node scripts/render-check.mjs`、`node scripts/check-docs.mjs` 均通过；移除 actor 校验的变异验证中 AC-WF-WAIVE-HARDEN-01 断言失败，恢复后通过。
