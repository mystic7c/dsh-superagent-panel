---
type: fix
title: 顶栏「收件箱待签」可点击进入对应工单
---
背景：四页签改版后收件箱 desk 不再可达，顶栏「收件箱待签 N 件」只是不可点击的文字，用户找不到待签工单入口。

修改点：`client/src/shell.js` 把有待签项的计数渲染为按钮，点击时 `GET engine/inbox` 并打开首个 blocking 项对应的工单详情（无 ticketId 时去来源或执行队列）；`client/src/live-ui.js` 补 tooltip 文案；`client/src/style.js` 补按钮样式；`scripts/render-check.mjs` 新增两条断言覆盖点击与跳转。

验证：`node --check index.js` 通过；`node scripts/check-keys.mjs`（1457/581/2081）；`npm run check:js`、`npm run types` 通过；`node scripts/render-check.mjs` 通过（含新增 2 条断言）。
