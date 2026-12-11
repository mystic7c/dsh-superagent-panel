---
type: fix
title: 驾驶舱目标表的负责人与底栏提示走 i18n
---
背景：目标表把「你」和底栏入口提示写成中文常量，英文界面仍显示中文；`ck2.updatedAt`、`ck2.reading` 两个键定义后未被使用。

修改点：`client/src/cockpit.js` 的 `ownerOf` 接收 `t`，需要你时读 `ck2.you`；底栏提示改用新键 `ck2.railNote`（中英各一条），
移除未使用的两个键。合并 `develop` 时同步重建 `client/index.js` 产物。

验证：`node --check index.js`、`node scripts/build-client.mjs --check`、`node scripts/check-keys.mjs`（1412/562/2023）、
`npm run types`、`npm run check:js`、`node --test lib/live/*.test.js`（1166/1166）、`node --test scripts/release.test.mjs`
（12/12）、`node scripts/render-check.mjs`（536 条 0 失败，1 项 UAT 夹具跳过）全绿。未启动真实 DSH 实例。
