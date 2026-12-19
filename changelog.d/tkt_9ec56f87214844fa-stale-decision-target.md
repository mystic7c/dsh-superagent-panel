---
type: fix
title: 协同 target 守卫改用当前契约目标，旧目标决定/消息 409 归档
---
背景：复核发现协同写入口把请求 target 与 `collab.goalId` 比较，而非与当前契约/候选 target 比较；导致当前 target 被误拒、旧 target 被误放行，且协同响应/计划错误路径缺少目标版本归档测试。

修改点：`CoordinationStore` 支持注入 `targetOfGoal`，`lib/live/engine.js` 以当前工作流契约 target 绑定；计划决定/回复、消息、等待恢复的 target 守卫与 stale 归档均以当前契约 target 对照请求 target，归档记录原/当前 target 与 `contract-changed` 原因；`adoptPlan`/`rejectPlan` 与 Engine 面板计划动作透传 target；补协同单测与 Engine 协同目标守卫集成测试（当前 target 生效、旧 target 409 归档且业务状态不变、重放幂等）。

验证：`node --test lib/live/*.test.js` 2451/2451 通过；`node --check index.js`、`node scripts/build-client.mjs --check`、`node scripts/check-keys.mjs`、`npm run types`、`npm run check:js`、`node scripts/render-check.mjs`、`node scripts/check-method.mjs`、`node --test scripts/release.test.mjs` 均通过。
