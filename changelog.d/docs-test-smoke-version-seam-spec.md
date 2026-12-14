---
type: docs
title: 增加后端冒烟版本探测可注入化验收规格
---
背景：`backend-smoke.test.js` 的版本证据用例依赖真实 `--version` 子进程与 3000ms 超时，在并行测试负载下偶发超时，会让工作流工单停在 `gate-blocked`。

修改点：新增 `docs/specs/use-cases/test-smoke-version-seam.md`，定义 UC-TEST-SMOKE-VERSION-SEAM 与三条单测 AC（版本探测测试缝、确定性用例、回归文档）。

验证：表格字段与证据类型符合 `lib/live/specs.js` 解析要求；CI 执行文档与全量闸门。
