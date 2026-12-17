---
type: fix
title: 成员 → Agent 实例 三个筛选条件并排一行
---
背景：Agent 实例页的「按目标筛选 / 按岗位筛选 / 按状态筛选」沿用两列字段网格，三个筛选被排成 2+1，第二行大量留白，显得散乱。

修改点：`client/src/style.js` 为 `.sa-field-grid.sa-instance-filters` 设为三列等宽网格，窄容器（≤620px）仍收成单列；重建 `client/index.js` 与 source map。`render-check.mjs` 增加断言确认三个 select 位于同一筛选网格且三列规则存在。

验证：`node scripts/render-check.mjs` 761/761（1 skipped）；构建产物、key 覆盖与 `check:js` 通过。
