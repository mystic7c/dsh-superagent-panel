---
type: fix
title: 程序节点复核成功时清除旧的等待原因
---
背景：AP 导入目标 G-000049 实跑中，validate-acs 与 pr-ready 两个程序节点复核转成功后，节点上仍保留上一拍的 lastError（如「AC 验证还没有收口（incomplete）」「等待 MR 流水线完成」），成功节点在台账与面板里带着过期错误。

修改点：lib/live/workflow-run.js 的第 3.5 节程序节点复核成功补丁补上 lastError: null；lib/live/workflow-run.test.js 新增 1 条回归。

验证：node --test lib/live/workflow-run.test.js 100/100 通过；Host 全量单测、check:js、types、render-check、check-method 均通过。
