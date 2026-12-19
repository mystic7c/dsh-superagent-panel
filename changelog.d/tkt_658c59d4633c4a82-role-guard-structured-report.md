---
type: fix
title: 收紧结构化 report 的只读守卫放行并补齐常见写任务识别
---
背景：复核发现只读岗位收到 `deliverable=report`、`structured=true` 的任务时，若标题/描述为“把接口对接一下 / 对接登录接口 / 登录问题要改 / 接入支付接口 / 上线新版本 / integrate the login API / apply the patch / drop the old column”等常见写任务，会凭 `structuredTask`/`readIntent` 直接放行；未分类文本同样可能静默放行。

修改点：`lib/live/role-guard.js` 扩展中英文写指令与变更语气模式（对接/接入/上线/升级/“要改”与 integrate/apply/drop 等），任务字段逐条分类，任何未分类文本不再因结构化 report 或单字段 readIntent 放行而转 `role_guard_review_required`；可写/中性岗位的 report 放行同样要求字段全部已分类。`lib/live/role-guard.test.js` 新增两组断言覆盖 8 条写任务在 title/body/description 的双向场景与未分类文本等待审阅。

验证：`node --test lib/live/role-guard.test.js` 18/18；`node --test lib/live/*.test.js` 2429/2429；`node --check index.js`、`node scripts/build-client.mjs --check`、`node scripts/check-keys.mjs`、`npm run check:js`、`node scripts/render-check.mjs` 均通过（未改 client/src，无需重建 client/index.js）。
