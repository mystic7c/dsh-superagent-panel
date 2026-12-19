---
type: fix
title: 配置预览高风险路由文案与 Bot 节点名快照完整性修复
---
背景：UC-CONFIG-PREVIEW 复核发现两处遗漏：设置页高风险确认块把路由/工作器的原始对象直接填入 `{from}`/`{to}`，渲染为 `[object Object]`；历史快照只把 `nodeRoles`/`stageRoles` 当作用户节点名映射，`nodeBots`/`stageBots` 中名为 `tokenizer`、`secret-review` 的节点会被脱敏规则误删，导致快照与恢复不一致。

修改点：
- `lib/live/config-impact.js`：导出 `formatRouting`/`formatWorkers`，复用影响预览的同一格式化文案。
- `client/src/settings.js`：高风险变更的 `executor.routing`/`executor.workers` 使用共享格式化函数生成可读的 `from → to`；重建 `client/index.js`。
- `lib/live/live-json.js`：将 `nodeBots`/`stageBots` 纳入不透明节点映射，节点名不再被秘密键正则误删；快照、差异与恢复保持一致，真实凭据键仍被过滤并由恢复保留当前值。
- 测试：`lib/live/config-preview.test.js` 新增 Bot 节点名快照/差异/恢复用例；`scripts/render-check.mjs` 新增高风险路由/工作器可读文案断言。

验证：Red 证据为修改前 `node --test lib/live/config-preview.test.js` 与 `node scripts/render-check.mjs` 均退出 1。修复后 `node --test lib/live/config-preview.test.js` 6/6；`node --test lib/live/*.test.js` 2474/2474；`node scripts/render-check.mjs` 通过（1 项既有 UAT 条件跳过）；`node scripts/build-client.mjs` 已重建产物，`node scripts/build-client.mjs --check`、`node --check index.js`、`node scripts/check-keys.mjs`、`npm run check:js`、`npm run types`、`node --test scripts/release.test.mjs` 12/12、`node scripts/check-method.mjs` 均通过。
