---
type: fix
title: 配置预览计数同源、恢复前影响预览与岗位名脱敏修复
---
背景：UC-CONFIG-PREVIEW 复核发现：仓库编辑弹窗的高风险确认块未复用保存前影响列表；客户端预览按工单阶段计数而 Host 按活跃 Run 计数，历史快照与保存前预览不一致；恢复旧快照前没有影响预览；缺少新运行使用新生效值与在跑任务保留快照的集成断言；秘密键正则误伤 nodeRoles/stageRoles 中名为 tokenizer/secret-review 的节点。

修改点：
- `lib/live/live-json.js`：`nodeRoles`/`stageRoles` 作为不透明映射处理，秘密键正则不再误伤节点名，快照与差异保留这些岗位；新增只读 `previewRestoreLiveConfig`，与恢复共用目标解析与影响预览；旧快照缺容器时仍保留当前凭据指针（`secretLeaves`）。
- `lib/live/engine.js`、`index.js`、`client/src/live-model.js`：新增恢复前影响预览接口（`POST engine/settings/history/:id/preview`，不改写文件）；`status.load.activeRuns` 与保存/恢复的 `previewContext().running` 同源。
- `client/src/settings.js`、`i18n.js`、`style.js`：预览优先使用 `load.activeRuns`；仓库编辑高风险确认块同时渲染共享影响列表；历史行「恢复」先展开同源影响预览并确认，取消不写入；预览错误 `role=alert`，补齐中英文文案。
- 测试：`config-preview.test.js` 覆盖节点名脱敏、恢复预览只读与一致性、旧快照回退；`engine.test.js` 断言 `activeRuns` 与恢复预览/恢复计数一致；`executor.test.js` 集成断言在跑 Run 保留原快照、新 Run 使用新生效值；`render-check.mjs` 覆盖高风险同源列表、恢复预览交互与错误态。

验证：Red 证据 `node --test lib/live/config-preview.test.js lib/live/engine.test.js && node scripts/render-check.mjs` 在基线退出 1。实现后：`node --test lib/live/*.test.js` 2473/2473（含 `config-preview.test.js` 5/5、`engine.test.js` 165/165、`executor.test.js` 新增集成用例）；`node --test scripts/release.test.mjs` 12/12；`node scripts/render-check.mjs` 通过（新增 8 项断言，1 项既有 UAT 条件跳过）；`node scripts/build-client.mjs` 已重建 `client/index.js`；`node scripts/check-keys.mjs`、`node --check index.js`、`node scripts/build-client.mjs --check`、`npm run check:js`、`npm run types`、`node scripts/check-method.mjs` 均通过。
