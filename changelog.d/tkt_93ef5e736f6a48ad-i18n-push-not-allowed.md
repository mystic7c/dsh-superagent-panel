---
type: fix
title: 对齐既有词条 executor.push-not-allowed 与 Host 两处原文
---
背景：G-000015 记录了既有 twin `executor.push-not-allowed` 的客户端词条只覆盖短句、与 Host 长句不一致的风险：`lib/live/executor.js` 两处共用该 code，短句（`publishHeld`）只有设置入口与打开后再交付，长句（`publishTicket`）还包含改动保留在工作树、可再发布或忽略并清理。中英文界面因此缺少长句里的说明。

修改点：
- `client/src/i18n.js`：仅扩充 `reason.executor.push-not-allowed` 的 zh 与 en 文本，使其同时覆盖两处 Host 原文的全部信息段（`设置 → 执行器`/`允许推送`、再交付、改动已保留在工作树、再发布、忽略并清理这张工单）；保留既有键与空占位符，其余词条（含 `routes.push-not-allowed`）不变。
- `lib/live/executor.js`：两处 Host 原文一字未改。
- `lib/live/executor.test.js`：把两处拒绝场景的正则断言升级为 Host 原文全文精确断言及 `executor.push-not-allowed` code 断言。
- `scripts/render-check.mjs`：新增 `UC-I18N-PUSH-NOT-ALLOWED-01/02` 断言，验证中文与英文渲染均包含全部信息段，且短、长两种 Host 输入都命中扩充后的同一字典完整句。
- `client/index.js` 与 `client/index.js.map`：重建并同步构建产物。

验证：`node --check index.js` 通过；`node scripts/build-client.mjs --check` 通过（32 modules，1239876 bytes）；`node scripts/check-keys.mjs` OK（1500 literal keys、1065 shared keys、2128 page-local keys、503 Host reason codes；585 static twin code occurrences，2 dynamic code，0 dynamic values）；`npm run types` 与 `npm run check:js` 通过；`node --test lib/store.test.js lib/live/*.test.js` 1937/1937 通过；`node --test scripts/release.test.mjs` 12/12 通过；`node scripts/render-check.mjs` 退出码 0（新增 2 项断言通过，0 项失败；1 项既有 SKIPPED）；`npm run proto:parity`、`proto:coverage`、`proto:values`、`check:states`、`check:routes`、`check:docs` 均通过。
