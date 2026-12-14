---
type: feat
title: 为路由内联程序错误补齐 routes.* 中英双语 twin 与客户端消费
---
背景：`index.js` 的路由层内联中文程序错误（执行器/推送预检、请求体与参数校验、未知待办/通知/信号/运行/工单/线程/接口、Octo 群/成员/用户读取包装、仓库/配置/恢复校验、引擎停止内联响应等）只有中文 `error`，英文界面仍显示中文；已有 `errorI18n` / `codedText` 链路可复用，但缺少路由层 code 与词条。

修改点：
- `index.js`：在保留所有原中文 `error`/`message` 逐字不变、原状态码、判定顺序和响应字段集合的前提下，为全部 54 个路由程序性中文错误生成点 additive 增加 `errorI18n: { code: 'routes.<原因>', values? }`（`ActionError` 走 `extra`，`send` 内联响应与 `BodyTooLarge` catch 走顶层字段）；动态 id/名称/状态/数字/方法/路径进入 `values`，包装保留的外部 `detail` 仅作为 value 不翻译；新增内部 `CodedError` 供 `eval.decision.tokenFile 未配置` 内层错误携带 code 并映射为组合 code `routes.eval-token-save-failed-missing-file`；引擎停止的可选前缀拆为 `routes.engine-stopped-reload` / `routes.engine-stopped-reload-sent`，UAT 地址缺失按有无仓库名拆为 `routes.uat-url-missing` / `routes.repo-uat-url-missing`。
- `client/src/i18n.js`：在 `reason` 字典补全 54 个 `routes.*` 的 `zh`/`en` 词条，`zh` 逐字等于 Host 原文，占位符与 Host `values` 一一对应，沿用 `codedText` 消费，未知 code 回退原文；重建 `client/index.js` 与 `client/index.js.map`。
- `scripts/check-keys.mjs`：Host reason code 扫描范围加入 `index.js` 中的 `routes.*` 字面量，要求中英词典均覆盖。
- 测试：新增 `lib/live/i18n-route-errors.test.js`（54 个 code 静态覆盖、词典占位符与 Host `values` 一致、英文渲染/中文保持/未知 code 回退）；`lib/live/api.test.js` 增补执行器未启用、请求体非法/过大、推送预检、未知实体/接口、Octo 包装、配置校验、UAT、eval token 组合 code 与引擎停止内联 `errorI18n` 断言；`scripts/render-check.mjs` 增补 UC-I18N-ROUTE-ERRORS-02 的英文三类代表、包装 detail、中文保持与未知 code 回退断言。

覆盖 code 清单（54 个）：
```
routes.executor-disabled, routes.push-not-allowed, routes.body-not-json
routes.engine-stopped-reload, routes.engine-stopped-reload-sent, routes.action-required
routes.inbox-unknown, routes.inbox-blocking, routes.notification-unknown
routes.notification-not-resendable, routes.signal-unknown, routes.signal-replay-unavailable
routes.signal-accept-unavailable, routes.signal-label-unavailable, routes.operation-unknown
routes.metrics-window-invalid, routes.octo-groups-read-failed, routes.octo-members-read-failed
routes.uid-required, routes.octo-user-read-failed, routes.repo-save-failed
routes.token-must-be-string, routes.octo-token-save-failed, routes.eval-token-file-missing
routes.eval-token-save-failed, routes.eval-token-save-failed-missing-file, routes.repo-not-found
routes.uat-url-missing, routes.repo-uat-url-missing, routes.settings-history-id-required
routes.settings-restore-failed, routes.settings-watch-chats-invalid, routes.settings-chat-repos-invalid
routes.repo-unknown, routes.settings-chat-not-watched, routes.route-must-be-object
routes.backend-disabled, routes.deliverable-unknown, routes.ticket-not-found
routes.merge-repair-push-disabled, routes.merge-repair-not-blocked, routes.merge-repair-not-conflict
routes.ticket-unknown, routes.ticket-candidate-restore-running, routes.gate-action-invalid
routes.answer-required, routes.ticket-automation-unavailable, routes.ticket-not-publishable
routes.thread-unknown, routes.evidence-compare-missing, routes.evidence-not-found
routes.engine-endpoint-unknown, routes.api-unknown, routes.body-too-large
```

未覆盖自由文本族（按设计不编码、不伪造 `routes.*`）：包装保留的外部 `error.message` / Octo 与远端返回 / 用户输入 / 日志（仅作 `values.detail` 原样带入）；`saveBots` / `verifyBackend` 原始 `error.message` 透传；写入 Ticket 时间线的 `发布 MR 失败：...` 提示（非 HTTP 错误响应）；异步失败返回体；既有英文程序性/访问控制错误（`invalid URL encoding`、`not found`、`goal access policy unavailable`、`goal access denied`、`live engine is not ready`、`ticket ... is not waiting for a gate decision`）；早期已有 `invalidI18n` / `cleanupFailedI18n` 与 `engine.*` / `goals.*` / `executor.*` / `workflow.*` twins 保持不变。

验证：`node --check index.js`、`node scripts/build-client.mjs --check`（32 modules，up to date）、`node scripts/check-keys.mjs`（OK：1499 literal keys、430 Host reason codes）、`npm run types`、`npm run check:js`、`node --test lib/store.test.js lib/live/*.test.js`（1924/1924）、`node --test scripts/release.test.mjs`（12/12）、`node scripts/render-check.mjs`（exit 0；1 个既有 UAT 跳过）、`node scripts/check-docs.mjs` 全部通过。
