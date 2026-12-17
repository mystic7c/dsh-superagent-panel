---
type: fix
title: 完成条件证据链接只滚动目标抽屉，不再顶起整个 DSH 面板
---
背景：点击完成条件卡片里的契约/AC 证据链接时，`GoalSheet` 的 `openAc` 用 `row.scrollIntoView({ block: 'center' })`
定位到「逐 AC 验证台账」行。`scrollIntoView` 会滚动所有可滚动祖先，连带把 DSH 宿主外框一起上推，顶部栏/侧栏移出
视口、面板底部出现一大片空白。

修改点：`client/src/cockpit.js` 的 `openAc` 与同类的待办定位（`openAttention`/`pendingAttention`）改用
`scrollPanelTo(target, { align: 'center' })`，只操作面板自己的滚动容器（目标工作区里是 `.sa-ck2-drawer-body`），
保留行高亮与键盘聚焦。顺带替换 `client/src/widgets.js` 的文档内锚点跳转和 `client/src/shell.js` 命令面板选项
导航里残留的 `scrollIntoView`，统一走 `scrollPanelTo`。`scripts/render-check.mjs` 增加两条回归：完成条件证据链接
能定位并高亮对应 AC 台账行；带宿主 frame 监控与抽屉几何桩时，AC 证据链接只调用抽屉的 `scrollTo`，不调用
`scrollIntoView`、不改宿主 `scrollTop`。

验证：`node scripts/build-client.mjs`、`node scripts/build-client.mjs --check`、`node --check index.js`、
`node scripts/check-keys.mjs`、`npm run types`、`npm run check:js`、`node scripts/check-method.mjs` 通过；
`node --test lib/live/*.test.js` 2181/2181；`node --test scripts/release.test.mjs` 12/12；
`node scripts/render-check.mjs` 773/773（另 1 项既有 skip）；`proto:parity` 155/155、`proto:coverage`、
`proto:values` 通过。`client/src` 中除注释外已无 `scrollIntoView` 调用。
