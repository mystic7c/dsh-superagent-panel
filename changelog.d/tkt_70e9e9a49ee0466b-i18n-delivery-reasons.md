---
type: feat
title: 补齐交付与投递程序原因双语化（executor / engine 双语 twin + 客户端消费）
---
背景：`workflow-run.js` 等模块已按「中文原文 + 稳定 code」双发，但 `lib/live/executor.js` 的交付持有/闸门/合并推送失败原因与 `lib/live/engine.js` 的投递/执行错误仍只有中文，英文界面只能回退中文显示，且动作错误在路由层丢失 `i18n` twin。

修改点：
- `lib/live/executor.js` / `lib/live/engine.js`：在原有中文字段逐字不变的前提下，为程序生成原因附带 `<field>I18n = { code, values? }` twin（`errorI18n` / `reasonI18n` / `textI18n` / `invalidI18n` / `cleanupFailedI18n`）；原有 16 个既有 twin（11 个 executor、5 个 engine.delivery-*）一字未改、未重复添加。
- `lib/live/goals.js`：`goalError(status, message, i18n)` 支持可选 twin，附加 `error.i18n` 而不改原文。
- `index.js`：路由错误响应透传 `errorI18n` / `invalidI18n` / `cleanupFailedI18n`（保留原 `error` / `invalid` 文本）。
- `client/src/api.js` 与 `client/src/i18n.js`：`ApiError` 通过 `codedText` 消费服务端错误 twin；补全 78 个新 `reason.*` 中英词条（38 个 `executor.*` + 40 个 `engine.*`），未知 code 回退 Host 原文；重建 `client/index.js`（及 source map）。
- 测试与渲染回归：`lib/live/i18n-delivery-reasons.test.js` 覆盖真实运行时原文与 twin 并存（闸门重试、合并修复前置、bot 文件损坏的 run.error/report.text、回答校验、返工恢复、验收拒绝、追加要求/停止拒绝、未知仓库抛出错误）；`scripts/render-check.mjs` 补三类原因英文渲染断言与未知 code 回退断言。

覆盖 code 清单（共 78 个，均为新增，无重复）：
- executor（38）：executor.answer-empty, executor.answer-wrong-status, executor.bot-backend-disabled, executor.bot-file-corrupt, executor.bot-file-invalid, executor.bot-file-version-unsupported, executor.budget-exhausted-publish, executor.budget-exhausted-repair, executor.budget-exhausted-worker, executor.budget-reservation-missing, executor.candidate-drift-unknown, executor.candidate-no-base, executor.checkpoint-resume, executor.engine-stopped, executor.gate-retry-no-worktree, executor.lifecycle-replaced, executor.merge-repair-no-conflict, executor.no-usable-bot, executor.repair-worker-exit-unconfirmed, executor.resume-backend-changed, executor.resume-gate-release, executor.resume-gate-retry, executor.review-candidate-missing, executor.review-scene-changed, executor.rework-base-restore-failed, executor.rework-no-candidate, executor.rework-no-worktree, executor.rework-unknown-ticket, executor.run-changed, executor.run-exit-unverified-publish, executor.run-exit-unverified-resume, executor.run-exit-unverified-start, executor.run-started, executor.stop-confirmed, executor.ticket-busy, executor.validation-scene-failed, executor.waiting-answer, executor.worker-exit-unconfirmed
- engine（40）：engine.accept-needs-deployed, engine.accept-needs-merge, engine.backend-unknown, engine.cleanup-branch-failed, engine.cleanup-failed, engine.cleanup-remove-branch-failed, engine.cleanup-remove-worktree-failed, engine.cleanup-worktree-failed, engine.dismiss-wrong-status, engine.goal-action-unknown, engine.goal-done, engine.goal-draft-unknown, engine.goal-not-workflow, engine.goal-not-workflow-short, engine.goal-notify-sent-after-error, engine.goal-queued, engine.goal-repo-missing, engine.goal-spec-changed, engine.goal-stopped, engine.goal-unknown, engine.inbox-blocking, engine.live-config-missing, engine.octo-token-missing, engine.repo-unknown, engine.revision-accepted, engine.revision-awaiting-answer, engine.revision-empty, engine.revision-ended, engine.revision-too-long, engine.revision-while-working, engine.signal-accept-config-unavailable, engine.signal-accept-is-command, engine.signal-accept-repo-disabled, engine.signal-label-invalid, engine.signal-replay-config-unavailable, engine.signal-replay-failed, engine.signal-replay-repo-disabled, engine.signal-replay-status, engine.stop-awaiting-answer, engine.stop-no-execution

未覆盖自由文本 / 程序原因家族（明确不在本切片编码范围）：
1. `lib/live/goals.js` 其余 `goalError` 与直接 `new Error` 中文程序原因（目标 CRUD、轮次/阶段推进、预算与验证提示等；本次只给 `goalError` 增加可选 `i18n` 透传，未逐点补 twin）。
2. `lib/live/engine.js` 的状态/自检/投影说明字段：`ticket` 状态详情、配置检查详情、`lastStatus`、readiness 原因、列表过滤原因、自检摘要等非动作错误文本。
3. `index.js` 路由层内联错误响应（缺字段、未知动作、导入/导出/设置校验等直接返回的中文文本），未附带 twin。
4. 活动流 `addActivity.detail`、worker 报告/提问正文 `worker.text`、prompt/规格/MR 描述模板、Octo 群聊/通知/评论回复文案。
5. 纯外部自由文本：`messageOf(error)` 直接抛出的错误、远端 API/git/磁盘错误原文、外部 CLI 输出、用户与工单自由文本（只作为 `values.detail` 或原样保留，不翻译）。
6. 仅英文的程序错误（按设计 Q1 决策保持原样）：`push_failed`、`mr_lookup_failed`、`publishTicket` 英文校验、`guard_failed`/`commit_failed` 外层英文等。
7. 既有 twin 的已知措辞差异：`executor.push-not-allowed` 词条短句与 Host 长句不一致，按「已有 twin 不改」约定保留并记录为风险。
8. `executor.no-usable-bot` 是防御性分支：正常配置路径会先被 bot 文件/解析校验拦截，运行时测试无法稳定触发该分支，仅补 twin 与词条并做客户端渲染断言。

验证：`node --check index.js` 通过；`node scripts/build-client.mjs --check` 通过（32 modules，1204318 bytes）；`node scripts/check-keys.mjs` OK（236 Host reason codes，中英 814 shared keys）；`npm run types` 与 `npm run check:js` 通过；`node --test lib/live/*.test.js` 1915/1915 通过（含新增 8 项）；`node --test scripts/release.test.mjs` 12/12 通过；`node scripts/render-check.mjs` 退出码 0（新增 UC-I18N-DELIVERY-REASONS-02 三类英文渲染与未知 code 回退断言通过）。
