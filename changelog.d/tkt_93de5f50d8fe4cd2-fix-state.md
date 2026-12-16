---
type: fix
title: 修复状态映射、视觉区分、队列计数、Bot 归属与完成态口径（UC-FIX-STATE）
---
背景：修复使用问题 02、08、10、11、12、14（`docs/specs/use-cases/fix-state.md`）：`workflow-held` 前后端映射不一致且交接误用额度冻结文案；执行中与已完成缺少独立语义视觉；队列计数前后端双源；operations 台账中的 Bot 未贯穿队列/目标/成员泳道/协作链历史；done 目标仍显示「第 N / M 轮」、误报未判定完成条件且仍显示自主推进中，完成页留白松散。

修改点：
- `lib/ticket-status.js`（新增）：Host/Client 共享状态契约，`workflow-held -> waiting`，未知状态统一兜底 `working` 并只告警一次，显式列出 run-level 豁免状态与可写 Ticket 状态清单。
- `lib/live/engine.js`、`lib/live/goals.js`、`lib/live/operations.js`：`stageOf`、队列计数与投影共用共享映射；`ticketBots`/`allRunsOf`/`botOfTicketsOf` 统一从 operations 台账最新带 Bot 的 run 解析归属（含终态，回退 `state.runs`）；`goalContext`、队列、目标工单与详情一致；`nextAction`/`doneWhen` 复用已解析完成条件并处理 delivery 豁免。
- `client/src/live-ui.js`、`client/src/ticket-detail.js`、`client/src/cockpit.js`、`client/src/execution.js`、`client/src/cockpit-model.js`、`client/src/style.js`、`client/src/i18n.js`：补齐 `workflow-held` 中英文标签/视图与交接专用文案；新增独立状态语义 token 与卡片/列头/节点状态图形（reduced-motion 下静态可辨）；顶部摘要、筛选、分组同源计数；成员泳道含 `workflow-held` 当前持有与终态历史计数，协作链展示历史参与；done 目标显示「第 N 轮完成」、`AutonomyStrip` 终态只读、`DoneSheet` 收紧；重建 `client/index.js` 与 `.map`。
- 测试：新增 `lib/live/ticket-status.test.js`，补充 `operations.test.js`、`cockpit-model.test.js`、`engine-goals.test.js`、`goals.test.js`、`goals-i18n.test.js` 与 `scripts/render-check.mjs` 断言。

验证：`node --test lib/store.test.js lib/live/*.test.js`（2119/2119 通过）；`node --test scripts/release.test.mjs`（12/12 通过）；`node --check index.js`；`node scripts/build-client.mjs --check`（34 modules，1468173 bytes）；`node scripts/check-keys.mjs`；`npm run check:js`；`node scripts/render-check.mjs`（711 项通过，1 项既有 UAT 用例跳过）。
