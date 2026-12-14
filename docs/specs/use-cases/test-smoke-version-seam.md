# 后端冒烟版本探测可注入化规格

## 背景

`host-tests` 闸门中的 `lib/live/backend-smoke.test.js` 用例「a CLI that answers records versioned evidence」会通过真实
子进程执行临时脚本 `<cli> --version`（`cliVersionOf` 的 spawnSync，固定 3000ms 超时）。在并行 Node 测试负载下该探测偶尔
超过 3 秒，版本变成 undefined，导致整个 `node --test lib/store.test.js lib/live/*.test.js` 闸门失败并让工作流工单停在
`gate-blocked`（G-000012 实际遇到两次；单独重跑 1904/1904 通过）。本规格要求给 `runBackendSmoke` 提供版本探测测试缝，
让冒烟测试不再依赖真实子进程与加载时序，默认生产行为保持真实探测。

## UC-TEST-SMOKE-VERSION-SEAM 冒烟版本探测可注入化

| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |
| --- | --- | --- | --- | --- | --- |
| AC-TEST-SMOKE-VERSION-SEAM-01 | 版本探测测试缝与默认行为不变 | `runBackendSmoke` 接收或不接收可注入的版本探测（同步函数或等价选项） | 调用 `runBackendSmoke('claude', { config, stateDir, spawnImpl, ... })`，分别传入注入探测与省略探测 | 传入注入探测时以注入结果为准（版本/缺失/错误字段按既有 `cliVersionOf` 返回形状消费），不再启动真实版本子进程；省略时仍调用 `cliVersionOf` 真实探测，冒烟成功/失败/超时/版本证据落账的既有返回与 ledger 字段保持兼容；注入探测抛错或返回缺字段时按已有「无法读取 CLI 版本」语义处理而不崩溃 | 单测 |
| AC-TEST-SMOKE-VERSION-SEAM-02 | 失败用例改为确定性注入 | 运行 `lib/live/backend-smoke.test.js` 中记录版本证据的用例及全部既有用例 | 将读版本用例改为使用注入探测（不依赖临时脚本、`/bin/sh` 与真实 3000ms 超时） | 「a CLI that answers records versioned evidence」不再创建/执行真实 `--version` 子进程，传入版本 `2.1.329` 时 ledger 记录该版本与 command；其余用例与断言（非零退出、无声超时、不可达后端等）保持通过；整份 `backend-smoke.test.js` 可在并行负载下稳定通过 | 单测 |
| AC-TEST-SMOKE-VERSION-SEAM-03 | 回归、构建与文档 | 新增测试缝后 | 运行 Host 全量测试、相关脚本检查并补 changelog.d 碎片 | `node --test lib/store.test.js lib/live/*.test.js` 全绿（含新增/恢复断言），`node scripts/check-keys.mjs`、`node --check index.js` 通过；changelog.d 碎片写明背景（host-tests 闸门偶发超时导致 gate-blocked）、修改点（可注入探测/测试改动）与验证数字 | 单测 |
