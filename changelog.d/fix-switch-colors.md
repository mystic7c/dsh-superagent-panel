---
type: fix
title: 开关配色改为打开绿色、关闭黑色、圆钮白色
---
背景：面板开关沿用原型的浅灰关闭态与深色打开态，用户要求所有开关统一为打开绿色、关闭黑色，圆钮保持白色。

修改点：`client/src/style.js` 覆盖 `.sa-proto .sa-switch` 轨道与圆钮颜色（打开 `#18865a`、关闭 `#111`、圆钮 `#fff`），对设置页与工单详情共用的 Switch 组件生效；`DESIGN.md` 同步配色约定；重建 `client/index.js` 与 source map。

验证：`node scripts/build-client.mjs --check` 通过（34 modules）；`node scripts/render-check.mjs` 767 项通过、1 项既有跳过、0 失败（新增开关三色断言）；`node scripts/check-keys.mjs`、`node --check index.js`、`npm run types`、`npm run check:js`、`node scripts/check-method.mjs` 通过。
