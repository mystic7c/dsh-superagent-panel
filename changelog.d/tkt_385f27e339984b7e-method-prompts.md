---
type: feat
title: S2 Method 提示段与节点结构化产物（method@1）
---
背景：方法论文档 §7.2 要求 Method Pack 以独立提示段注入 worker，并要求 design/draft、implement、review-code、investigate/re-verify 产出可严格校验的结构化 JSON；旧模板与无方法配置仓库必须保持兼容。

修改点：`lib/live/prompts.js` 新增 `PROMPT_ORDERS.method=130`、`PROMPT_SECTION_NAMES.method` 与优先级说明；`lib/live/executor.js` 新增 `methodBriefOf` 并在 `workerBrief`/DSH 与 CLI 提示段注入摘要（仅显式方法配置或 spec-v1/非默认契约摘要时生效，legacy ac-table brief 不变）；`config.js`/`repos.js` 记录显式 method 配置标记；`goals.js` 冻结 SPEC 章节；`workflow.js` 新增 `change@4`、`validation-only@2`、`investigate-change@2`、`converge@3` 并标记 `reportSchema: 'method@1'`，旧版本保持原样；`workflow-run.js` 为新模板输出各角色 JSON 契约，严格校验唯一行首 ```json 围栏、缺字段/维度/场景覆盖与四维评审矛盾，缺项走现有失败路由，implement 变更报告同样校验；`client/src/i18n.js` 补充中英文 reason key 并重建 `client/index.js`。

验证：`node --check index.js`、`node scripts/build-client.mjs --check`、`node scripts/check-keys.mjs`、`npm run check:js` 通过；`node --test lib/live/*.test.js`（2058 项，修正原 goals 用例为新默认模板 method@1 报告后全通过）；`node scripts/render-check.mjs` 见执行结果。
