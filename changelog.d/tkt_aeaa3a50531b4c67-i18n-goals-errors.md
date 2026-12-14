---
type: feat
title: 为目标动作程序错误补齐 goals.* 中英双语 twin 与路由透传
---
背景：`lib/live/goals.js` 面向 API/面板的程序性中文错误（目标 CRUD、轮次/阶段推进、范围/纠偏、预算/用量豁免、动作/确认/取消/归档、工作流契约/节点/补证/例外/签收等）只带中文 `message`，英文界面仍显示中文；5xx 路由响应也未透传已有 `error.i18n`。

修改点：
- `lib/live/goals.js`：在保留原中文 `message`（逐字不变）、原 `httpStatus`、抛错位置与判定顺序的前提下，为全部 `goalError` 生成点（含 waiver 拒绝表与动态兜底分支、台账/仓库模板包装、`WorkflowStoreError` 4xx 重建）附加 `error.i18n = { code: 'goals.<区域>-<原因>', values? }`；`values` 仅含数据或明确不翻译的外部 detail，中文兜底文案拆为独立 code（如台账持有者 `goals.ledger-held-by-instance` / `goals.ledger-held-by-other`、被测版本已变 / 未确认、签收回执问题 / 不一致）；已有 twin 与纯外部自由文本不改。
- `index.js`：4xx 既有 `errorI18n` 行为不变；500/503 分支在现有 `{ error }` 上 additive 增加 `errorI18n`（仅当 `error?.i18n?.code` 存在）。
- `client/src/i18n.js`：补全 139 个 `goals.*` 的 `zh`/`en` 词条，`zh` 逐字等于 Host 原文，占位符与 Host `values` 一一对应，沿用 `reason` 字典与 `codedText` 消费；未知 code 回退原文。重建 `client/index.js` 与 `client/index.js.map`。
- `scripts/check-keys.mjs`：扫描范围扩展到 `lib/live/goals.js` 与 `goals.*` 前缀 code。
- 测试：新增 `lib/live/i18n-goals-errors.test.js`（词典/占位符/静态覆盖、目标生命周期错误、工作流动作错误、台账初始化失败）；`lib/live/api.test.js` 增补 404/500 路由 `errorI18n` 透传断言；`scripts/render-check.mjs` 增补 UC-I18N-GOALS-ERRORS-02 的英文渲染（CRUD、豁免校验、台账/工作流包装、中文保持、未知 code 回退）断言。

覆盖 code 清单（139 个）：
```
goals.ac-goal-done, goals.ac-id-required, goals.ac-request-conflict
goals.ac-result-invalid, goals.ac-table-missing, goals.ac-unknown-contract
goals.ac-unknown-spec, goals.accept-decision-unparseable, goals.accept-evidence-changed
goals.accept-evidence-changing, goals.accept-evidence-original-changed, goals.accept-evidence-unsettled
goals.accept-goal-state, goals.accept-hard-rule-not-exemptible, goals.accept-input-required
goals.accept-needs-target, goals.accept-not-applied, goals.accept-original-changed
goals.accept-original-invalid, goals.accept-outcome-invalid, goals.accept-read-problem
goals.accept-receipt-mismatch, goals.accept-receipt-problem, goals.accept-request-conflict
goals.accept-scene-changed, goals.accept-template-invalid, goals.accept-upstream-pending
goals.assign-bot-id-invalid, goals.bind-needs-confirm, goals.bot-id-invalid
goals.cancel-not-queued, goals.candidate-changed-confirm, goals.candidate-sha-invalid
goals.confirm-not-applied, goals.contract-revision-changed-action, goals.contract-revision-changed-bind
goals.contract-revision-changed-confirm, goals.contract-revision-changed-evidence, goals.correction-empty
goals.correction-goal-done, goals.correction-kind-invalid, goals.draft-missing
goals.draft-unknown, goals.engine-disposed, goals.evidence-goal-done
goals.evidence-note-required, goals.evidence-note-too-long, goals.evidence-request-conflict
goals.evidence-request-id-required, goals.evidence-request-id-too-long, goals.exception-failure-changed
goals.exception-goal-done, goals.exception-no-failure, goals.exception-rejected
goals.exception-scene-changed, goals.finding-already-resolved, goals.finding-category-manual
goals.finding-code-defect-manual, goals.finding-contract-revision-changed, goals.finding-decision-corrupt
goals.finding-decision-stale, goals.finding-original-corrupt, goals.finding-original-problem
goals.finding-request-conflict, goals.finding-resolution-required, goals.finding-resolved-by-other
goals.finding-snapshot-changed, goals.finding-snapshot-missing, goals.finding-target-mismatch
goals.finding-unknown, goals.goal-missing, goals.goal-not-workflow
goals.goal-not-workflow-hint, goals.goal-unknown, goals.goals-not-loaded
goals.ledger-exists, goals.ledger-held-by-instance, goals.ledger-held-by-other
goals.ledger-init-failed, goals.ledger-taken-over, goals.node-action-invalid
goals.node-request-conflict, goals.node-retry-invalid, goals.node-unknown
goals.objective-length, goals.old-run-busy, goals.repo-template-invalid
goals.repo-unknown, goals.reservation-id-required, goals.reservation-id-too-long
goals.reservation-unknown, goals.resume-done, goals.resume-state-invalid
goals.scope-done, goals.sequence-overflow, goals.sequence-unavailable
goals.start-blocked-by-converging, goals.start-not-queued, goals.stop-done
goals.target-required-confirm, goals.target-required-import, goals.validation-import-empty
goals.validation-import-gaps, goals.validation-import-invalid, goals.waiver-accounting-hold
goals.waiver-already-waived, goals.waiver-changed, goals.waiver-changed-since-decision
goals.waiver-decision-corrupt, goals.waiver-decision-mismatch, goals.waiver-decision-missing
goals.waiver-decision-unparseable, goals.waiver-goal-state, goals.waiver-ledger-blocked
goals.waiver-ledger-state, goals.waiver-reason-required, goals.waiver-reason-too-long
goals.waiver-rejected, goals.waiver-released, goals.waiver-reported
goals.waiver-request-conflict, goals.waiver-request-id-invalid, goals.waiver-reservation-state
goals.waiver-reservation-unknown, goals.waiver-reserved, goals.workflow-contract-missing
goals.workflow-ledger-rejected, goals.workflow-stop-request-failed, goals.workflow-target-changed-action
goals.workflow-target-changed-confirm, goals.workflow-target-changed-evidence, goals.workflow-target-changed-finding
goals.workflow-target-unconfirmed-ac-record, goals.workflow-target-unconfirmed-action, goals.workflow-target-unconfirmed-confirm
goals.workflow-target-unconfirmed-evidence, goals.workflow-target-unconfirmed-finding, goals.write-unverified
goals.writer-stopped-lifecycle
```

未覆盖自由文本族（按设计不编码、不伪造 `goals.*`）：外部/跨模块错误正文与包装 detail（仓库模板校验明细、文件系统/写入错误、git/worker/远端响应、`WorkflowStoreError` 原 message、waiver `outcome.reason` 与 `detail`、finding `problem`/`check.errors`、导入 gaps 与字段校验 errors、`readProblem`/回执 `problem`、验证证据/报告文本）、用户输入与自由说明（objective、note、reason、补证说明等）本身，以及英文加载错误 `'unexpected goals document'`；早期已有 twin（`engine.*`、`executor.*`、`workflow.*` 等）保持原样。

验证：`node --check index.js`、`node scripts/build-client.mjs --check`、`node scripts/check-keys.mjs`、`npm run types`、`npm run check:js`、`node --test lib/store.test.js lib/live/*.test.js scripts/release.test.mjs`、`node scripts/render-check.mjs`、`node scripts/check-docs.mjs` 见交付验证结果。
