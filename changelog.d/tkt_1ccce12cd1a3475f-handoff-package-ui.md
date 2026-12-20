---
type: fix
title: 交接包只读展示与渲染回归：绑定、恢复上下文、额度占用、无法核对缺口与旧版空态
---
背景：实例替换、协调者替换与同工单新 Run 交接卡需要展示可核验的持久交接包；此前只读视图缺少列表展开（发现/决定/未决/证据）、字段级过期/缺失就地报错与旧版空态断言，且含 undefined 字段的包摘要经 JSON 持久化后会误报摘要不符。

修改点：新增 client/src/handoff-package.js 只读交接包组件与字段级错误文案映射，接入实例交接卡、协调者交接卡与任务交接卡；修复展开按钮的 i18n 传参，展示版本/摘要、额度占用、无法核对项与可折叠技术详情（长摘要可换行）；交接包摘要/内容指纹先做 JSON 归一化，保证持久化前后一致；scripts/render-check.mjs 增加交接包版本摘要、缺口、折叠字段、发现/决定/未决/证据、旧版空态与过期就地报错断言，lib/live/handoff-package.test.js 增加摘要往返回归。

验证：node --test lib/live/*.test.js 2506/2506；node scripts/render-check.mjs 899 项断言通过、0 失败；node scripts/build-client.mjs --check 通过；node scripts/check-keys.mjs 通过；npm run check:js 通过；node scripts/check-method.mjs 通过。
