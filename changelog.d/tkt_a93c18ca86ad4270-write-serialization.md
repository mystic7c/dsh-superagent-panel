---
type: feat
title: 现场归属恢复、队列晋升与只读现场边界修正
---
背景：只读任务与同现场写任务需要严格的持久现场归属；独立复核发现 reconcile 重放会重复派单、晋升不校验工单状态、损坏台账被投影为空、释放失败仍清理现场、未绑定实例的 report 任务伪造归属等问题。

修改点：`site-ownership.js` 重放 reconcile 返回 `promoted:null` 且不重复晋升；升级带 `accept` 过滤与队列退回/清理能力；`engine.js` 晋升时过滤停止/暂停/失效工单，派发前保留 pending 并在拒绝或暂停时幂等释放/退回，重启恢复与核对联动只派发一次；`goals.js` 透传现场投影 `readProblem`/`available:false`，新增 `workflow.reconcile-site` 动作及中英文词条；`executor.js` 所有 report 任务使用独立只读现场，缺少真实实例时拒绝派发，写任务保持既有工单实例兼容，release 失败保留现场转 unknown；`client/src/i18n.js` 补齐 `executor.site-instance-missing` 与 `site.ledger-unreadable` 并重建 `client/index.js`。

验证：`node --test lib/live/site-ownership.test.js lib/live/write-serialization.test.js` 17/17；`node --test lib/live/*.test.js` 2526/2526；`node scripts/build-client.mjs --check` 通过；`node scripts/check-keys.mjs` 通过；`npm run check:js` 通过；`node scripts/render-check.mjs` 通过；`node scripts/check-method.mjs` 4/4。
