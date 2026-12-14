---
type: docs
title: 增加后端冒烟测试零真实版本探测验收规格
---
背景：G-000013 后 `backend-smoke.test.js` 其余用例仍触发真实 `--version` 子进程（3000ms 超时），复核已观察到约 3008ms 的探测超时，并行负载下仍可能阻塞 host-tests 闸门。

修改点：新增 `docs/specs/use-cases/test-smoke-zero-spawn.md`，定义 UC-TEST-SMOKE-ZERO-SPAWN 与三条单测 AC（全部用例注入版本探测、保留默认 ENOENT 覆盖、回归文档）。

验证：表格字段与证据类型符合 `lib/live/specs.js` 解析要求；CI 执行文档与全量闸门。
