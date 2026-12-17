---
type: fix
title: 保留完整工作流报告并释放未启动的工单预留
---
背景：AP 导入目标实跑中，需求 JSON 被普通工单的 20000 字符摘要上限截断；工作树创建失败且尚未启动 worker 时，工作流预留未释放。

修改点：工作流报告保留完整内容，超出 100000 字符时明确报错（workflow-run.js / executor.js）；工作树创建失败且尚未启动 worker 时释放预留，已启动和用量未知的运行保持原有核算。新增两项回归。

验证：node --test lib/live/executor.test.js 与 lib/live/workflow-run.test.js 通过（含新增 2 项回归）。
