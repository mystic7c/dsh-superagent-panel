---
type: feat
title: 面板内确认式豁免未上报用量
---
背景：`workflow.waive-usage` 动作与台账已存在，但 Host 目标投影只给出全部预留，客户端也没有待豁免提示与确认式入口，操作者无法在面板内完成 UC-UI-USAGE-WAIVE-01/02/03。

修改点：`lib/live/workflow-store.js` 的预算投影新增只读 `waivableReservations`（按豁免动作同一口径筛选未上报、未豁免的 `consumed`/`unknown` 预留，输出 id/节点/阶段/状态/tokens 等快照）；`client/src/cockpit.js` 在目标工作区验证台账的保守冻结提示附近列出待豁免预留，点击打开确认弹窗——展示契约修订/候选与所选预留、必填原因（trim 非空、≤500 字）、调用 `workflow.waive-usage` 并携带 `reservationId/reason/expectedRevision/expectedTarget/requestId`（不传 actor），取消不发请求，成功展示服务端回执并刷新，失败保留输入与同一 requestId 供重试；旧 Host 缺字段时不渲染且不破坏既有分支。中英文案进入共享文案表，`scripts/render-check.mjs` 补齐对应断言并同步构建 `client/index.js`，`docs/pages.md` 补充说明。

验证：`node --test lib/live/*.test.js` Host 1900/1900 通过，`node --test scripts/release.test.mjs` 12/12 通过，`node scripts/render-check.mjs` 615 项通过（1 跳过），`node --check index.js`、`node scripts/build-client.mjs --check`、`node scripts/check-keys.mjs`（1481 literal / 736 shared / 2109 page-local / 158 reason codes）、`npm run check:js` 均通过。
