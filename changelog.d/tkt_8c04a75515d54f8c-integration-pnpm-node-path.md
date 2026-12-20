---
type: fix
title: 整合候选依赖引导测试在登录 shell 重置 PATH 后仍保留 Node 路径
---
背景：`lib/live/candidate-integration.test.js` 的 pnpm shim 通过 `BASH_ENV` 在登录 shell 读完 profile 后前置 shim 目录，但 Ubuntu runner 的 profile 可能重置 PATH，导致后续前端闸门里的 `node -e ...` 找不到 Node（exit 127）；本地 mock PATH 测试未覆盖这一层，表现为 CI `test (22)` 失败。

修改点：
- `BASH_ENV` 同时前置 `binDir` 与 `dirname(process.execPath)`，确保无宿主 pnpm 且登录 profile 重置 PATH 时，pnpm 走测试 shim、Node 仍可执行；不修改生产代码。
- 断言保持：`bootstrap:pnpm`/`gate:frontend` 通过，shim 参数日志为 `install --frozen-lockfile`。

验证：
- Red：`env -i PATH=/usr/bin:/bin HOME=/tmp/tkt_8c04-redhome /tmp/node22official/bin/node --test --test-name-pattern "default verifier runs executor dependency bootstrap" lib/live/candidate-integration.test.js` 修复前 `gate:frontend` 失败 `exit=127`，退出码 1（日志 `/tmp/tkt_8c04-red.log`）。
- Green：同一模拟 profile 重置 PATH 的命令通过；另在无 pnpm 的 `PATH` 下 Node 22 运行 `node --test lib/live/candidate-integration.test.js` 14/14 通过。
