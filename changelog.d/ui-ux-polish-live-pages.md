---
type: fix
title: 流水线程、Bot 列表/详情、Worker 设置与待验收工单的布局收敛
---
背景：原型的全局 `.sa-proto .sa-field` / `.sa-proto .kv` 规则覆盖了 Live 组件：线程详情的事实条被拉成多行巨高行，Bot 列表的名称、ID 与在线状态挤在一起，Bot 详情与 Worker 设置的字段互相重叠。待验收工单还在页头、交接卡和未决列表里重复放了 4 个指向验收区的入口。

修改点：
- `client/src/style.js`：以更高优先级恢复 `.sa-field` 的纵向表单布局与 `.sa-kv-inline` 的横向事实条；Bot 列表名称与在线状态同行、ID 独占一行；Bot 详情不换行挤压、编辑器下拉铺满列宽；Worker 每个后端改为独立卡片，模型选择与 CLI 路径落在开关下方。
- `client/src/settings.js`：Bot 列表行拆出 `.sa-bot-row-head` / `.sa-bot-row-id`；Worker 后端卡改用 `.sa-worker-backend` / `.sa-worker-meta` 结构，移除内联样式。
- `client/src/ticket-detail.js`：待验收只在页头保留一个「去验收」动作；移除交接卡的「查看验收证据」「去处理」跳转，未决列表中的「待你验收」改为纯文本。
- 重新构建 `client/index.js` 与 source map；`scripts/render-check.mjs` 更新验收跳转断言，并补充 Worker 卡片与 Bot 行结构断言。

验证：
- `node --check index.js`、`node scripts/build-client.mjs --check`、`node scripts/check-keys.mjs`、`npm run types`、`npm run check:js` 全通过。
- `node --test lib/live/*.test.js`：1937/1937 通过；`node --test scripts/release.test.mjs`：12/12 通过；`node scripts/check-docs.mjs` 通过。
- `node scripts/render-check.mjs`：648 项通过、0 失败、1 项既有跳过。
- 独立实例浏览器实测：流水→触发详情事实条收为两行且无空白；成员→Bot 列表无重叠、详情字段紧凑、编辑器下拉满宽；设置→Worker 后端卡片无重叠；待验收工单仅页头一个「去验收」按钮。
