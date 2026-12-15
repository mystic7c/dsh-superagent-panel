---
type: fix
title: 后端冒烟版本探测可注入化（稳定 host-tests 闸门）
---
背景：`host-tests` 闸门中 `lib/live/backend-smoke.test.js` 的版本证据用例通过临时 `/bin/sh` 脚本执行真实 `<cli> --version`（`cliVersionOf` 固定 3000ms 超时），并行 Node 测试负载下偶发超时，导致 `node --test lib/store.test.js lib/live/*.test.js` 失败、工单停在 `gate-blocked`（G-000012 实际出现两次）。

修改点：`lib/live/backend-smoke.js` 为 `runBackendSmoke` 增加同步 `probeVersion` 测试缝（沿用 `cliVersionOf` 返回形状），省略时仍走 `cliVersionOf(command, { cache: false })` 真实探测；传入时只调用注入探测、不回退真实探测，注入抛错、非函数值或返回缺字段/非法形状统一归一化为既有「不可读版本」语义（继续冒烟、不伪造版本、不崩溃），`missing: true` 仍优先提前返回 `CLI 不在` 且不启动冒烟/不落账。`lib/live/backend-smoke.test.js` 将版本证据用例改为不存在命令路径 + 注入 `{ version: '2.1.329' }`，不再创建临时脚本或触发真实 `--version` 子进程；保留其余既有用例与断言，并新增注入缺失（含 executable 回退）、抛错、缺字段/非法形状与非函数注入的边界断言。生产调用点 `lib/live/engine.js` 与 `lib/live/backend-capability.js` 不变。

验证：`node --test lib/live/backend-smoke.test.js` 9/9 通过；`node --test lib/store.test.js lib/live/*.test.js` 1907/1907 通过；`node --test scripts/release.test.mjs`、`node scripts/render-check.mjs`、`node scripts/check-keys.mjs`（1499 literal keys）、`node --check index.js`、`node scripts/build-client.mjs --check`、`npm run types`、`npm run check:js`、`npm run check:docs` 均通过。
