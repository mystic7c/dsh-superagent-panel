---
type: fix
title: 整合候选复核修复：独立复核节点与自动复验、交付绑定路径、子候选替代校验与闸门同口径
---
背景：复核发现整合候选缺少生产路径的绑定独立复核节点/自动复验与交付链绑定，默认复验器闸门语义与 executor 偏离，子候选被替代未校验，且原碎片前缀与测试数声明不准确（UC-CANDIDATE-INTEGRATION）。

修改点：
- `lib/live/goals.js`：创建整合候选时生成绑定其自身 `kind/id/commit/tree/digest` 的待办独立复核节点 `review-integration-<id>`；子候选有效性校验补上来源工单被替代（`status=superseded`/`supersededBy`）与验证记录被替代/撤销的拒绝；默认整合复验器直接复用 executor 的 `gateCommands`/`gateCommandFor`/`evidenceMissing`/`insideRealRoot`/`runCommand`，与 executor 同口径校验 `passChangedFiles`、`requireOutput` 与越界 `cwd`，失败检查证据照常落盘。
- `lib/live/workflow-run.js`：独立复核节点结果绑定整合候选身份；工作流循环在绑定该整合候选的独立复核节点通过后自动调用 `verifyIntegrationCandidate` 在全新现场复验；交付节点在整合候选自身复验通过后自动调用 `bindIntegrationDelivery` 将待交付工单/run/工作树指向整合候选，未通过或失败时保持交付 hold 并说明原因，单候选交付路径不变。
- `lib/live/engine.js`：新增 `Engine.bindIntegrationDelivery` 与 `workflow.integration.bind`：校验当前整合候选自身已独立复验通过、子候选有效且无漂移，重定向 held 工单/run/工作树到整合候选 commit/tree，记录 `integrationBindings` 与 `previousCandidates` 审计，同绑定重放幂等，缺候选/未验证/被替代/树漂移稳定拒绝。
- `lib/live/candidate-integration.test.js`：新增/扩展用例覆盖子候选被替代拒绝、绑定复核节点、工作流循环自动复验、默认复验器闸门同口径与交付绑定重定向/幂等（10/10）。
- 修正 `changelog.d/tkt_3f32cd3b3df94a2e-candidate-integration.md` 的整合候选前缀（`intcand_<16位摘要>`）与测试数声明；更新 `docs/pages.md` 说明新生产路径；不改客户端、不升 `package.json` 版本、不改 `CHANGELOG.md`。

验证：
- Red 证据：/tmp/tkt_c9d3c51fe4c84871-red.log（新测试跑在 HEAD 生产代码上，10 项中 5 项失败）
- `node --test lib/live/candidate-integration.test.js`：10/10 通过
- 其余闸门见工单报告
