---
type: fix
title: 整合候选依赖引导测试自备 pnpm shim，去除 CI 对宿主 pnpm 的依赖
---
背景：PR #308 的 GitHub Actions `test (22)` / `test (24)` 在无 `pnpm` 的 runner 上失败——`lib/live/candidate-integration.test.js` 的依赖引导用例直接调用宿主 `pnpm install --frozen-lockfile`，结果为 `exit 127`，而本机装有 pnpm 所以本地闸门为绿。

修改点：
- 测试临时目录生成可执行 `pnpm` shim（记录参数并创建 `node_modules`），通过 `PATH` 与 `BASH_ENV` 在登录 shell 读取 profile 后再前置该 shim 目录，避免宿主 pnpm 或 `bash -lc` 重排 PATH 影响结果；测试结束恢复 `PATH`/`BASH_ENV`。
- 断言 shim 参数日志为 `install --frozen-lockfile`，证明执行器依赖引导确实调用 shim 且随后前端闸门通过；不修改生产代码。

验证：
- Red（无 pnpm 环境）：`BASH_ENV=/tmp/tkt_fb7110aca7e145b3-redenv.sh /opt/homebrew/bin/node --test --test-name-pattern "default verifier runs executor dependency bootstrap" lib/live/candidate-integration.test.js` 修复前 `bootstrap:pnpm` 失败 `pnpm install failed (exit 127)`，退出码 1（日志 `/tmp/tkt_fb7110aca7e145b3-red.log`）。
- Green（`PATH` 仅含 node 符号链接与系统目录、无 pnpm）：`env -i PATH=/tmp/tkt_fb7110aca7e145b3-redbin:/usr/bin:/bin HOME=/tmp/tkt_fb7110aca7e145b3-emptyhome /opt/homebrew/bin/node --test lib/live/candidate-integration.test.js` 14/14 通过（日志 `/tmp/tkt_fb7110aca7e145b3-green-nopnpm.log`）。
