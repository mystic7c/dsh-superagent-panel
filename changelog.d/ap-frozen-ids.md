---
type: fix
title: 工作流任务说明使用持久契约的验收项
---
背景：实跑发现验收器读取持久契约的 acs，派单说明仅读取 acIds；两者不一致时任务说明把冻结外编号当成验收项，报告校验随即拒绝。

修改点：workflowBrief 与报告校验复用同一解析逻辑（contractAcIdsOf），展示编号、标题与预期；method@1 简报明确冻结编号是唯一允许的 acIds / scenarioIds，新增业务 AC 在规格、steps 和测试中落实而不加入冻结数组；新增持久化契约回归。

验证：node --test lib/live/workflow-run.test.js 98/98 通过（含新增回归断言）。
