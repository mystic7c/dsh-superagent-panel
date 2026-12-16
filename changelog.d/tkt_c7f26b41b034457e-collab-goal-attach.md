---
type: feat
title: 目标开启/推进自动接入协同与协调者，补齐四类内置岗位映射与目标协同摘要
---
背景：开启或推进目标时不会自动创建/复用协同与内置协调岗实例；仓库缺协同策略配置、内置实施岗与 taskRole/lifecycleStage→岗位映射，目标投影与工作区也没有协同、协调者、实例与策略摘要。

修改点：`lib/live/repos.js` 与 `lib/live/live-json.js` 新增 `workflow.coordination`（`enabled` 与 `policy`）、`workflow.nodeRoles`、`workflow.stageRoles` 的归一化与保存校验；`lib/live/roles.js` 新增内置实施岗 `role-builtin-implementer`、任务/阶段岗位映射与 `resolveNodeRole`、实例 `scope.bind`；`lib/live/dispatch.js`/`executor.js` 在真实派单路径附带 `nodeRole` 并传入角色库，显式映射到内置岗位不再误报 blocked；`lib/live/coordination.js` 新增 `effectiveCoordinationPolicy`（目标 autonomy 与仓库配置取更严格交集）；`lib/live/engine.js` 在 `openGoal`、`goal.open`/`goal.resume` 与 `goalTick` 兜底自动创建或复用协同、绑定并跨协同重绑协调者实例 scope，补充协同预检诊断，目标投影输出 `collaboration` 摘要（`latestEvent.at` 回退 `createdAt/updatedAt`）；`lib/live/goals.js` 投影带出 `collaboration`；客户端 `client/src/cockpit.js` 新增目标工作区协同摘要（`null` 空态、旧 Host `undefined` 整块不渲染、跳转协同/实例、中英词条）与 `style.js` 样式，并重建 `client/index.js`；同步 `docs/pages.md`、`docs/reference/goal-contract.md` 与测试。

验证：`node --test lib/live/goal-collab-attach.test.js` 9/9 通过；`node --check index.js`、`node scripts/build-client.mjs --check`、`node scripts/check-keys.mjs`、`npm run check:js`、`node scripts/check-method.mjs`、`node scripts/render-check.mjs` 通过；`node --test lib/live/*.test.js` 2134/2134 通过。
