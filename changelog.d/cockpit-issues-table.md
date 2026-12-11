---
type: feat
title: 驾驶舱改为目标表 + 详情抽屉
---

背景：驾驶舱的窄栏卡片列表在目标数超过 6 个时，进度与待办要逐卡滚动才看得全；重新设计按用户选定的「Linear 式问题台」
方向，把目标列表整宽化，详情改成右侧抽屉，抽屉里保留原目标头 / 完成条件 / 验收证据 / 协作链 / 工单泳道。

修改点：`client/src/cockpit.js` 去掉 Rail，新增 GoalTable（四个筛选 chips 带计数、六列表格、
`通过/总数 AC`、表底 `rail-note` 入口提示、bar 右侧「新建目标」）与常驻抽屉（GoalSheet 始终挂载，`hidden` 收起，
× 与 Escape 关闭）；`client/src/style.js` 新增 `.sa-ck2-*` 样式与 980px / 720px 容器查询；
`scripts/render-check.mjs` 把驾驶舱断言从「目标栏卡片 + 目标头」改成「表格行 + 抽屉」；
`docs/pages.md` 驾驶舱小节同步；新增 `PRODUCT.md` 产品契约（重构时页面与结论/下一步口径）。

验证：`node --check index.js`、`node scripts/build-client.mjs --check`（30 modules）、`node scripts/check-keys.mjs`
（1400/562/2014）、`npm run types`、`npm run check:js` 全通过；`node --test lib/live/*.test.js` pass 1166 fail 0；
`node --test scripts/release.test.mjs` 通过；`node scripts/render-check.mjs` 523/523 通过（SKIPPED 1 为单独跑时的已知项）。
