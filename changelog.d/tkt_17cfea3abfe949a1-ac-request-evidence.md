---
type: feat
title: 单条 AC 请求补证（ac.request-evidence 与确认式入口）
---
背景：可人工确认的 AC 在证据不足时只能直接给通过/未达成，无法只追加一条可审计的补证请求；补证请求需要独立于判定，不能写入验证记录或改变 AC 结论与验收结果。

修改点：Host 新增 `ac.request-evidence` 动作（`lib/live/engine.js`、`lib/live/goals.js`）与 `evidence-request` 台账类型（`lib/live/workflow-store.js`），校验基础形状、目标/契约与完成态、契约修订/被测版本、AC 存在与 requestId 幂等/冲突，失败分支不改台账；记录只追加不可变项（服务端注入操作者），不进入判定。`refreshWorkflow()` 与只读校验快照投影每条 `workflow.acs[].evidenceRequest`，只暴露与当前有效契约（修订、规格摘要、被测版本）一致的最近一次请求，契约变化后旧请求失效但仍留在台账。客户端（`client/src/cockpit.js`、`client/src/style.js`）在可人工确认 AC 行提供确认式「请求补证」入口：必填说明（≤1000 字）、展示契约修订与被测版本、取消不发请求、失败保留输入与 requestId、成功展示回执并刷新、双语覆盖；工作流 AC 行展示最近补证请求摘要。同步 `docs/pages.md`、`scripts/render-check.mjs`、Host 单测与 `client/index.js` 构建产物。

验证：`node --test lib/live/*.test.js` 1904/1904 通过；`node --test scripts/release.test.mjs` 12/12 通过；`node scripts/render-check.mjs` 退出码 0（0 失败，1 条原有 skip）；`node scripts/check-keys.mjs` 通过（1499 literal keys）；`node --check index.js`、`node scripts/build-client.mjs --check`、`npm run types`、`npm run check:js` 均通过。
