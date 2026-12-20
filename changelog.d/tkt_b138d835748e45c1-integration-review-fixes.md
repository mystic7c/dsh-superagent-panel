---
type: fix
title: 整合候选复核修复：子候选逐 AC 核对最新验证与独立复验复用依赖引导
---
背景：复核发现整合候选子候选准入使用单个通配槽位记录最新验证，后到的部分 AC 通过会覆盖先前 AC 的失败/撤销；默认整合复验未复用 executor 的依赖引导，前端闸门在无 node_modules 的全新验证现场失败（UC-CANDIDATE-INTEGRATION）。

修改点：
- `lib/live/goals.js`：`_integrationChildCheck` 按契约每个 AC 记录其最新验证记录（不再使用 `*` 通配槽位），要求缺失的 AC 覆盖仍报 `integration.child-scope-incomplete`，任一 AC 最新记录失败/撤销/被替代即拒绝整合与交付；默认整合复验器在仓库闸门前调用 `runGateBootstrap`，在前端闸门存在时执行 `pnpm install --frozen-lockfile` 并记录 `bootstrap:pnpm` 检查，引导失败保存失败证据并跳过后续闸门。
- `lib/live/executor.js`：导出 `runGateBootstrap` 供整合候选独立复验器复用。
- `lib/live/candidate-integration.test.js`：新增部分 AC 通过不掩盖先前失败记录与默认复验器先执行依赖引导再跑前端闸门两项回归断言（12/12）。
- `docs/pages.md`：补充逐 AC 最新验证核对与整合复验依赖引导说明。

验证：
- Red 证据：/tmp/tkt_b138d835748e45c1-red.log（新测试在修复前失败，12 项中 2 项失败）
- `node --test lib/live/candidate-integration.test.js`：12/12 通过
- `node --check index.js`、`node scripts/build-client.mjs --check`、`node scripts/check-keys.mjs`、`npm run -s types`、`npm run -s check:js` 通过
- `node --test lib/live/*.test.js`：2538/2538 通过；`node scripts/check-docs.mjs`、`node scripts/check-method.mjs`、`node scripts/render-check.mjs` 通过
