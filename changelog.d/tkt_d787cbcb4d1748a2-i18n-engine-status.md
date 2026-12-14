---
type: feat
title: 为引擎状态、自检与投影说明补齐 status.* 中英双语 twin 与客户端消费
---
背景：动作错误与路由错误已双语化，但 `lib/live/engine.js` 及其直接状态来源里的引擎状态详情、配置自检、readiness、列表过滤原因、后端核验/冒烟 reason 与 `lastStatus` 等程序生成说明仍只有中文；同时 `sourceStatuses` 丢 `detailI18n`、`backendStateOf` 丢 `reasonI18n`、`status()` 丢 `disabledReasonI18n`，英文界面下这些说明仍显示中文。外部自由文本与活动流正文按设计不编码，已有 twin（`engine.*`、`routes.*`、`workflow.*`、`executor.*`、`ci.*`、`goals.*`）保持不变。

修改点：
- `lib/live/engine.js`：在原有中文字段逐字不变、判定顺序与字段顺序不变的前提下，additive 增加 `<field>I18n = { code: 'status.*', values? }` twin：
  - 列表过滤原因：`filteredMessagesOf` 每行新增 `reasonI18n`（`status.filter.*`，含高风险主题走 `values.topic`；无 topic 时用独立变体 `status.filter.high-risk-generic` 承接既有中文兜底 `命中高风险主题（生产 / DDL / 合并 / 密钥）`，未知 code 不附 twin 并保持 `reason = code` 回退）；
  - 来源状态详情：`octoStatusOf` / `repoStatusOf` 新增 `detailI18n`（`status.source.octo.*`、`status.source.repo.*`，仓库名走 `values.repo`），`sourceStatuses` 的 Octo 卡与仓库卡透传 `detailI18n`；`loaded.error` / `stored.detail` 外部观测不编码；
  - 配置自检：`testConfig` 的未知仓库 `errorI18n` 与 `checks[].detailI18n`（`status.selfcheck.*`，HTTP 状态/耗时走 `values.status` / `values.ms`），Node 版本、仓库路径、`loaded.error`、`error.message` 外部观测不加 twin；
  - readiness：`shadowReadiness` 返回 `reasonI18n`（`status.readiness.*`），`judgeFor` 透传，`status().eval.decision` 新增 `disabledReasonI18n`；
  - 后端核验/冒烟：`backendStateOf` 的 `checking` 与失败 smoke reason 透传 `reasonI18n`，`runSmoke` 保存失败时的 `reasonI18n` / catch 产生的 `smoke-crashed` twin；`lastStatus` 的 Octo token 缺失、`live.json enabled`、引擎未启用、配置缺失、启动失败（`errorI18n`）均带 twin；`status().engine.last` 为完整 `lastStatus`，`engine.lastError` 仅在来自 `lastStatus` 时透传 `lastErrorI18n`，状态里的外部 `lastError` 不带 twin；`addActivity.detail` / 外部 `result.error` 不编码。
- `lib/live/backend-capability.js`：`cliVersionOf` 的 `errorI18n` 与 dsh/CLI 可用性 `reasonI18n`（`status.backend.*`）。
- `lib/live/backend-smoke.js`：派生的网络/输出诊断拆出结构化 parts 但原文逐字不变，所有 `runBackendSmoke` 失败/成功分支附 `reasonI18n`（CLI 命令、路径、退出码、输出尾部、超时秒数走 `values`）。
- `client/src/i18n.js`：`reason` 词典补齐全部 58 个 `status.*` code（字典键 `reason.status.*`）的中英成对词条，占位符与 Host `values` 一致，沿用 `codedText` 消费，未知 code 回退原文。
- 客户端消费：`client/src/source.js` 来源详情与信号/过滤原因优先 `reasonI18n` 并保持旧 `reasonCode` 回退，新增 `filteredReasonText`；`client/src/settings.js` 自检错误/检查详情、后端 reason、判定模型 readiness 行消费 twin；`client/src/live-ui.js` 问题投影中的引擎与来源详情消费 twin；`client/src/overview.js`、`client/src/execution.js` 的 `lastError` 消费 `lastErrorI18n`；重建 `client/index.js` 与 `client/index.js.map`。
- 测试与校验：新增 `lib/live/i18n-engine-status.test.js`（过滤原因全 code 与未知回退、来源/自检/readiness/后端/引擎 lastStatus 与 lastError 投影 twin、外部文本无 twin）；更新 `lib/live/backend-capability.test.js`、`lib/live/backend-smoke.test.js`、`lib/live/engine.test.js` 现有期望与 twin 断言；`scripts/render-check.mjs` 新增 UC-I18N-ENGINE-STATUS-02 英文三类（状态/来源详情、自检/readiness、过滤/后端 reason）、中文保持、未知 code 回退断言；`scripts/check-keys.mjs` 扫描 `backend-capability.js`/`backend-smoke.js` 的 Host `status.*` code，并校验同一 code 的中英占位符一致。

覆盖 code 清单（58 个）：
```
status.filter: context-only, high-risk, high-risk-generic, source-not-watched, sender-not-allowed, not-text,
  model-skip, model-risk, model-uncertain
status.source: octo.config-missing, octo.trigger-disabled, octo.token-missing, octo.poll-failed,
  repo.executor-disabled, repo.gitlab-token-missing
status.selfcheck: unknown-repo, config-readable, config-missing, token-configured, token-missing,
  fetch-unavailable, http, project-missing, disabled, enabled
status.readiness: mode, endpoint-missing, token-missing
status.backend: dsh-no-preset-service, dsh-default-preset, dsh-preset-resolved, dsh-preset-missing,
  checking, evidence-missing, evidence-valid, cli-version-changed, cli-version-changed-unknown,
  cli-missing, cli-version-unreadable, cli-command-missing, smoke-no-command, smoke-cli-missing,
  smoke-exit-code, smoke-exit-output, smoke-exit-network, smoke-no-ok, smoke-timeout,
  smoke-timeout-output, smoke-timeout-network, smoke-spawn-failed, smoke-passed,
  smoke-passed-unknown, smoke-crashed
status.engine: octo-token-missing, live-enabled, disabled, config-missing, start-failed
```

未覆盖家族（按设计不编码外部自由文本/未纳入本票的程序文本）：
- 外部观测与用户输入：`messageOf(error)` / 路由 `error`、`loaded.error`、`stored.detail`、Git/磁盘/CLI/远端输出、`addActivity.detail`、`state.lastError`、`judgeFor` 中的外部错误、`result.error`；
- 未纳入本票的既有程序说明：`deriveInboxItems` 的标题/摘要、`prompts.note`、`dispatch.js` 文案、`doc.sources.octo.detail` 事件游标、规则/决策 `reason` 列表文本、工单标题/预览等；这些字段保持原文，后续按同一 twin 约定单独覆盖。

验证：`node --check index.js`、`node scripts/build-client.mjs --check`（32 modules，up to date）、`node scripts/check-keys.mjs`（OK：1500 literal keys、1065 shared keys、2128 page-local keys、430 Host reason codes）、`npm run types`、`npm run check:js`、`node --test lib/store.test.js lib/live/*.test.js`（1929/1929）、`node --test scripts/release.test.mjs`（12/12）、`node scripts/render-check.mjs`（exit 0；1 个既有 UAT 跳过）。
