---
type: feat
title: 独立本机控制命令支持固定检查、模型中断与跨进程恢复
---
背景：独立 SQLite 存储缺少可运行的本机控制入口。

修改点：新增 scripts/kernel-control.mjs，对专用目录执行 init、status、run、show、resume。允许本包语法检查、Codex 版本探测和固定只读算术题，先预留后运行，结果未知不自动重试。

验证：控制入口专项 6/6 通过，隔离目录执行两种固定任务并跨进程回读。另用真实 Codex 中断后新 Run 重做，同一请求重复恢复不再启动。未接管生产引擎。
