---
type: fix
title: 后端冒烟测试运行用例全部注入版本探测（零真实 --version 子进程）
---
背景：G-000013 为 `runBackendSmoke` 增加了 `probeVersion` 测试缝并改了版本证据用例，但 `lib/live/backend-smoke.test.js` 中非零退出、无声超时、不可达后端 3 个运行用例仍通过 `fakeCli` 创建并执行临时 `#!/bin/sh` 脚本，触发真实 `<cli> --version` 探测（`spawnSync` 固定 3000ms 超时），并行负载下偶发超时，且「silent CLI」用例的 `Date.now() - startedAt < 2000` 时间断言容易受探测耗时影响。

修改点：`lib/live/backend-smoke.test.js` 删除 `fakeCli` 临时脚本辅助及仅其使用的 `chmodSync`、`writeFileSync` 导入；非零退出、无声超时、不可达后端 3 个运行用例改为指向不存在的命令路径并注入确定性 `probeVersion: () => ({ missing: false, version: '2.1.329' })`，不再创建/执行临时脚本或触发真实 `--version` 子进程；既有断言全部保留（含 `Date.now() - startedAt < 2000` 与 `SMOKE_TIMEOUT_MS === 60000`）。默认缺失用例继续省略 `probeVersion` 且指向不存在可执行路径，走真实 `cliVersionOf` 的 ENOENT 路径，并将 `spawnImpl` 改为计数抛错实现、新增 `spawned === 0` 断言；注入 `{ missing: true }` 的两条缺失断言保持不变。生产代码 `lib/live/backend-smoke.js`、`backend-capability.js` 与 `engine.js` 未改。

验证：`node --test lib/live/backend-smoke.test.js` 9/9 通过；`node --test lib/store.test.js lib/live/*.test.js` 1907/1907 通过；`npm run check:js`、`node scripts/render-check.mjs`、`node scripts/check-keys.mjs`（1499 literal keys）、`node --check index.js`、`node scripts/build-client.mjs --check` 均通过。
