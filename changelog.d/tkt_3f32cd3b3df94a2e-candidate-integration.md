---
type: feat
title: 多子候选整合候选、独立复验与组合失败交付拒绝
---
背景：既有冻结/漂移/验证现场保护只覆盖单个候选；多个独立子候选需要在同一已批准基线上确定性地整合，并以整合候选自身身份独立复验后才能交付（UC-CANDIDATE-INTEGRATION）。

修改点：
- 新增 `lib/live/candidate-integration.js`：只接受显式批准且可解析为 commit SHA 的基线；校验 2 个及以上互异原子子候选（各自独立复验通过、当前有效且绑定基线一致）；按 `(id, commit)` 规范排序后以 `git diff | git apply --index` 在 detached 临场确定性整合，重叠路径/无法确认顺序/补丁冲突/漂移/失效分别抛稳定 code（`integration.conflict` 等）；整合候选强制 `kind=integration`、独立 `intcand_<16位摘要>` 命名空间与前缀，摘要覆盖 schemaVersion/kind/基线/有序子候选绑定（id/commit/tree/digest/来源）/结果 commit/tree；复用既有 `freezeCandidate`/`candidateDrift`；不修改单候选冻结公式。
- `lib/live/goals.js`：`refreshWorkflow` 投影 `workflow.integration`（当前/历史整合候选与拒绝审计）；`createIntegrationCandidate`（`requestId`+规范输入摘要幂等，异内容 409；失败只追加 `integration-rejection` 审计不进入候选列表）、`verifyIntegrationCandidate`（以整合候选为唯一输入创建独立 validation scene，校验前后漂移，写入 `integration-verification` 证据绑定整合候选身份并归档迟到结果）、`integrationDeliveryHold`（当前整合候选自身 passed 且未漂移才放行；失败/未验/被替代分别返回稳定 code 与中文原文）；并在 `WorkflowStore` 记录格式中放行新记录 kind。
- `lib/live/engine.js`：新增受鉴权动作 `workflow.integration.create` / `workflow.integration.verify` / `workflow.integration.history`，actor 由服务端注入；`deliveryHold` 对整合目标独立判定并要求自身复验通过，单候选既有口径保持不变。
- `client/src/cockpit.js` + `client/src/i18n.js`：验证台账内新增整合候选卡片（独立类型标记、基线/子候选来源/摘要/树、状态文字+图标、拒绝与组合失败证据、交付已阻止说明、独立复验动作与防重复/错误保留输入），中英双语词条；重建 `client/index.js`。
- 测试 `lib/live/candidate-integration.test.js` 覆盖 AC-CANDIDATE-INTEGRATION-01/02/03；文档补充 `docs/pages.md` 验证台账说明。不升 `package.json` 版本、不改 `CHANGELOG.md`。

验证：
- `node --test lib/live/candidate-integration.test.js`：7/7 通过（后续复核修复新增用例后共 10/10，见 `tkt_c9d3c51fe4c84871-candidate-integration-review-fixes.md`）
- `node scripts/check-keys.mjs`、`node scripts/build-client.mjs --check`、`node scripts/render-check.mjs`、`node scripts/gates.mjs`：见工单报告
