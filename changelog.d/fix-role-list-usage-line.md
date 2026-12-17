---
type: fix
title: 成员 → 岗位库左侧列表去掉“（在用 N）”，保留实例数与在飞任务
---
背景：岗位库左侧列表每行显示「0 个实例（在用 0） · 在飞任务 0」，「在用 N」与实例数重复，造成视觉噪音。

修改点：`client/src/roles.js` 新增 `members.roles.usageListLine`（`{instances} 个实例 · 在飞任务 {tasks}`），左侧列表行改用它；详情面板「使用与实例」仍沿用带在用数的 `usageLine`。重建 `client/index.js` 与 source map；`render-check.mjs` 增加断言确认列表行不含「在用」。

验证：`node scripts/render-check.mjs` 760/760（1 skipped）；构建产物、key 覆盖与 `check:js` 通过。
