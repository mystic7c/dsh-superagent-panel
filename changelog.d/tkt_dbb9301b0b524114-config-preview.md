---
type: feat
title: 设置保存前影响预览、生效值快照与历史回查
---
背景：预算上限、协同试点与岗位/路由配置在保存前缺少影响预览，保存后也无法从历史快照回查生效值与当时的预览（UC-CONFIG-PREVIEW）。

修改点：
- 新增 `lib/live/config-impact.js` 纯函数：归一化/比较前后配置，按实际变化生成预算上限、协同试点、岗位/路由、Worker 影响行（含受影响目标、岗位、在跑数量、新运行生效范围与历史快照提示）；缺字段旧配置按默认值回退；高风险判断与预览共享输出。
- `lib/live/live-json.js`：白名单补 `executor.maxConcurrent` 与仓库 `workflow.coordination.enabled/nodeRoles/stageRoles` 校验；保存快照 schema v2 记录脱敏后的 `config`、`after`、`effective` 与 `preview`，过滤秘密字段并兼容旧历史条目；历史差异继续识别外部写入。
- `lib/live/config.js`、`engine.js`、`executor.js`、`index.js`：补齐默认值/生效值投影，保存返回生效信息，新运行使用新生效值，在跑任务保留启动快照。
- 设置页（`client/src/settings.js`）：保存栏与高风险确认块渲染同一影响预览；仓库编辑弹窗支持协同试点与岗位映射并同步展示影响/高风险确认；历史弹窗展示生效值与保存前预览，旧快照温和降级；补齐中英文文案并重建 `client/index.js`。
- 测试：新增 `lib/live/config-preview.test.js`，扩展 `scripts/render-check.mjs` 覆盖预览纯函数、高风险同步、历史回查与旧快照降级。

验证：`node --test lib/live/*.test.js` 2469/2469；`node scripts/render-check.mjs` 通过（1 项既有 UAT 条件跳过）；`node scripts/check-keys.mjs`、`node --check index.js`、`node scripts/build-client.mjs --check`、`npm run check:js`、`node scripts/check-method.mjs` 均通过。
