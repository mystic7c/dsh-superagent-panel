---
type: fix
title: 修复无规格范围交付目标的全仓 AC 泄漏与目标专属验收工作流
---
背景：G-000092 真实自开发目标暴露 D-08/D-09：空 scope 的交付型目标把仓库 214 条 AC 误当验收范围，并因 `deliveryNoScope` 绕过目标级工作流，既产生无关人工确认与错误进度，也无法由协调 Agent 为目标生成验收条件。

修改点：`lib/live/goals.js` 将可用的无范围交付目标改为 goal-local 工作流目标，按仓库配置选择含 `draft-requirements` 的模板，写入并冻结目标专属 AC，契约确认、投影与漂移判定均只读该目标 AC；存量无范围交付目标不再回退全表，显式范围与 loop 空范围语义保持不变。`lib/live/workflow.js` 增加目标模板选择；`lib/live/workflow-run.js` 支持 `draft-requirements` 生成并校验 `acceptanceCriteria`，草稿成功后原子写入目标/账本；`lib/live/verification.js`、`lib/live/engine.js`、`client/src/cockpit.js` 同步契约、预检、卡片与 SpecBar 展示；重建 `client/index.js` 和 `.map`。无可用 AC 表或规格损坏时保留 bootstrap 自举路径。

验证：`node --test lib/live/*.test.js` Host 2581/2581；`node --test scripts/release.test.mjs` 12/12；`node scripts/render-check.mjs` 933 项通过（1 项 UAT 归属夹具跳过）；`node --check index.js`、`node scripts/build-client.mjs --check`、`node scripts/check-keys.mjs`、`npm run types`、`npm run check:js`、`node scripts/check-method.mjs` 均通过。
