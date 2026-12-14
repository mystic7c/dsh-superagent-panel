# 后端冒烟测试零真实版本探测规格

## 背景

G-000013 为 `runBackendSmoke` 增加了 `probeVersion` 测试缝并改了版本证据用例，但 `lib/live/backend-smoke.test.js` 其余 CLI
运行用例（非零退出、无声超时、不可达后端等）仍通过 `fakeCli` 临时 `#!/bin/sh` 脚本触发真实 `--version` 子进程（`spawnSync`
固定 3000ms 超时）。复核实测「non-zero exit」用例已出现约 3008ms 的探测超时（用例仍通过但很脆弱），「silent CLI」用例含
`Date.now() - startedAt < 2000` 时间断言，在并行负载下仍可能失败阻塞 host-tests 闸门。本规格要求消除测试中所有非缺失 CLI
路径的真实版本探测子进程。

## UC-TEST-SMOKE-ZERO-SPAWN 后端冒烟测试零真实版本探测

| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |
| --- | --- | --- | --- | --- | --- |
| AC-TEST-SMOKE-ZERO-SPAWN-01 | 运行用例全部注入版本探测 | `lib/live/backend-smoke.test.js` 中所有需要可读版本继续冒烟流程的用例（版本证据、非零退出、无声超时、不可达后端、缺失输出等） | 运行整份测试并检查用例构造 | 每个需要非缺失版本继续冒烟的用例都通过 `probeVersion`（或等价测试缝）提供确定性版本，不再创建/执行 `#!/bin/sh` 等临时可执行脚本触发真实 `--version` 子进程；command 可为不存在的路径；既有断言（ok/reason/ledger/超时与 `SMOKE_TIMEOUT_MS`/`smokeArgs` 等）不被删除或弱化；`silent CLI` 用例不再受真实版本探测耗时影响且时间断言稳定通过 | 单测 |
| AC-TEST-SMOKE-ZERO-SPAWN-02 | 默认探测路径仍有确定性覆盖 | 需要覆盖省略 `probeVersion` 的默认 `cliVersionOf` 路径 | 运行缺失 CLI 的 ENOENT 用例及相关测试 | 保留一个省略注入且指向不存在可执行路径的用例，断言缺失语义与不写 ledger/不启动冒烟，不依赖脚本执行或真实 CLI；注入 `{missing:true}` 与默认 ENOENT 两条缺失路径均被断言；测试文件不再需要 `fakeCli` 临时脚本辅助（可移除或仅保留不执行脚本的实现），整份 `backend-smoke.test.js` 以及 Host 全量在并行负载下稳定通过 | 单测 |
| AC-TEST-SMOKE-ZERO-SPAWN-03 | 回归、构建与文档 | 修改测试后 | 运行 Host 全量测试、相关检查并补 changelog.d 碎片 | `node --test lib/live/backend-smoke.test.js`、`node --test lib/store.test.js lib/live/*.test.js`、`node scripts/check-keys.mjs`、`node --check index.js` 通过；changelog.d 碎片写明背景（其余用例仍真实探测偶发超时）、修改点（全部用例注入版本探测、保留默认 ENOENT 覆盖）与验证数字；不升版本、不改 CHANGELOG、不改客户端产物 | 单测 |
