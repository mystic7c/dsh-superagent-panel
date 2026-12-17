---
type: fix
title: 工作流目标的完成条件跟随契约终点，已完成时不再显示条件未达成
---
背景：G-000049 实跑收口在 pr-ready，但面板「完成条件」仍显示「UAT 部署成功 未达成」：确认卡对 GitLab change 工作流展示的是「GitLab MR 必需检查通过，等待授权合并」，而 open() 冻结的仍是 loop 模式的「UAT 部署成功」；该工作流本来只做到 MR 检查通过、不合并也不部署，投影只能把条件判为未达成，与目标「已完成」矛盾。

修改点：lib/live/goals.js 新增 prReadyWorkflowOf / prReadyConditionLabel / doneWhenForGoal，open、promote、setRange 与自举转 loop 都按仓库工作流冻结完成条件——change / investigate-change 的第一条条件是 pr-ready（GitLab 标签「GitLab MR 必需检查通过，等待授权合并」，GitHub 标签「PR 必需检查通过，等待授权合并」）；project() 对 id=pr-ready 以及旧记录里仍叫 uat_deployed_ok 但契约终点为 pr-ready 的条件，在到达 pr-ready / merged / deployed 时记为达成并写明终点，台账不可读时统一显示「工作流终点待核对」。lib/live/engine.js 的 goalDraft 复用同一函数，确认卡与目标记录一致。docs/quickstart.md 同步「完成之后」说明。lib/live/goals.test.js、lib/live/engine-goals.test.js 新增 3 条回归。

验证：node --test lib/live/*.test.js 2176/2176 通过；node --check index.js、node scripts/build-client.mjs --check、node scripts/check-keys.mjs、npm run types、npm run check:js、node scripts/render-check.mjs、node scripts/check-method.mjs、node --test scripts/release.test.mjs 均通过。
