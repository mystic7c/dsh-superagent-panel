---
type: fix
title: 完成条件的卡片文字不再与证据链接重叠
---
背景：目标工作区的「完成条件」卡片同时挂了原型通用的 `cond` / `cond-body` / `cond-label` / `cond-value` /
`cond-detail` / `cond-link` 类名。`prototype-css` 中的 `.sa-proto .cond{display:flex}` 优先级高于面板自己的
`.sa-ck-condition{display:grid}`，把两行网格压成一行图标+文字+链接；较长的条件名被截断，状态「已达成」与右侧证据
链接挤在一起甚至重叠。

修改点：`client/src/cockpit.js` 的完成条件卡片改用独立的 `sa-ck-condition-*` 类名（图标、标题、状态、详情、
证据区），`client/src/style.js` 补齐对应网格、换行、状态配色与证据区样式，不再复用原型 `.cond` 系列规则。
`scripts/render-check.mjs` 新增回归断言，确保卡片元素不再带 `cond-*` 类名且标题/状态/详情/证据结构完整；
`scripts/proto-parity.mjs`、`proto-coverage.mjs`、`proto-pixel.mjs` 同步把条件卡片标记为面板自有形态。

验证：`node scripts/build-client.mjs`、`node --check index.js`、`node scripts/check-keys.mjs`、`npm run types`、
`npm run check:js`、`node scripts/check-method.mjs` 通过；`node --test lib/live/*.test.js`（2181/2181）、
`node --test scripts/release.test.mjs`（12/12）、`node scripts/render-check.mjs`（771/771，另 1 项既有 skip）、
`npm run -s proto:parity`（155/155）、`proto:coverage`、`proto:values` 通过。另用真实 Chrome 对 560px 宽卡片做
computed-style 冒烟：`display:grid`、两行区域 `"icon main" "evidence evidence"`，标签/状态/证据互不重叠。
