---
type: fix
title: 流水 → 触发 右侧线程信息改为紧凑排布
---
背景：线程详情的 5 组「线程信息」沿用可伸展的 `.sa-kv-inline` 网格，每项 `flex: 1 1 220px` 被拉宽，形成 3+2 的稀疏布局，留白多且不紧凑。

修改点：`client/src/thread-detail.js` 给线程信息增加 `sa-kv-compact` 类；`client/src/style.js` 让紧凑变体下 `.kv-row` 按内容宽度排布（`flex: 0 1 auto`），在桌面宽度下一行排下 5 项、变窄自动换行。重建 `client/index.js` 与 source map；`render-check.mjs` 增加断言确认 5 项线程信息使用紧凑样式。

验证：`node scripts/render-check.mjs` 762/762（1 skipped）；构建产物、key 覆盖与 `check:js` 通过。
