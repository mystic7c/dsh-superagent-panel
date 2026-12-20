# 整合候选验证证据绑定与子候选来源防伪（G-000087 第 8 轮复核后续）

## 背景

G-000087 的整合候选功能（UC-CANDIDATE-INTEGRATION）已按最完善一轮（候选 230accf3）合入 `develop`。该轮独立复核指出两项真实契约缺口：生产写入的 gate / fullVerify / autonomous verification 记录缺少 `candidate` 身份绑定（`lib/live/gate-evidence.js:162-181`、`lib/live/workflow-run.js:1469-1487,2010-2028`），而 `eligibleChildren` 依赖 `record.candidate`，导致真实目标无可选子候选，`_integrationChildCheck` 退化为仅按 target commit 匹配，无法核验 tree/digest/id 与来源；子候选 `source`/`ticketId` 仅信任调用输入，生产验证记录不携带 `ticketId`/`source`，已被替代的子候选可通过伪造或省略 source 通过校验，测试仅用人工记录、未覆盖真实记录生产者。另有一处既有测试抖动：`lib/live/i18n-engine-status.test.js:200` 清理临时目录 `ENOTEMPTY` 竞态导致 `test (22)` 偶发失败。本规格要求补齐生产记录绑定、子候选来源校验与测试稳定性。

## UC-INTEGRATION-EVIDENCE 整合候选证据绑定与来源校验

| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |
| --- | --- | --- | --- | --- | --- |
| AC-INTEGRATION-EVIDENCE-01 | 生产验证记录绑定候选身份与来源 | gate、fullVerify、autonomous 验证记录由生产写入方生成 | 生产写入的验证记录携带 `candidate` 身份对象（id/commit/tree/digest 或等价摘要绑定），并在写入时从冻结候选/目标、工单与来源上下文派生 `ticketId`/`source` 等来源字段，不信任调用输入；记录摘要校验与 `eligibleChildren`/`integrationViewOf` 读取契约一致 | 真实目标产生的验证记录可被 `eligibleChildren` 识别（不依赖人工记录）；候选身份与来源字段纳入记录摘要校验；旧记录保持兼容或以显式来源标记区分。单测覆盖生产写入方与读取方一致性 | 契约 |
| AC-INTEGRATION-EVIDENCE-02 | 子候选身份与来源防伪校验 | 整合候选校验子候选（`_integrationChildCheck`） | 子候选校验必须核对记录中的 candidate 身份（id/commit/tree/digest）与 child 绑定一致，来源（source/ticketId）取自落盘记录而非请求输入；伪造或省略 source、已被替代/撤销的子候选项、target/树漂移必须被拒绝并记录原因 | 合法子候选通过；伪造、缺失或省略 source、被替代子候选、target 或树漂移拒绝并留因；整合测试使用真实验证记录生产者（非人工 fixture）覆盖通过、拒绝与篡改场景 | 单测 |
| AC-INTEGRATION-EVIDENCE-03 | 测试稳定化与回归文档 | 完成上述改动后 | 修复或稳定 `lib/live/i18n-engine-status.test.js:200` 的临时目录清理 `ENOTEMPTY` 竞态（如补齐异步后台任务桩或等待退出）；补 changelog.d 碎片并更新文档；运行完整检查 | 该测试多次重复运行不抖动；新增与既有 candidate/integration/verification/i18n 测试通过；`node --test lib/live/*.test.js`、`node scripts/check-keys.mjs`、`node scripts/build-client.mjs --check`、`node scripts/render-check.mjs`、`node scripts/gates.mjs` 通过；不升版本、不改 CHANGELOG | 单测 |
