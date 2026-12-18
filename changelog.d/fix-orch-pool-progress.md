---
type: fix
title: 协同与工作流共用并发池，重启核对占用并按无进展停车
---
背景：协同运行与工作流节点各自按台账预留，一个目标内并发没有统一上限；Host 重启后协同预留保持 reserved 会永久冻结预算；连续无新结果的协调者/成员运行不会停车。

修改点：新增 `lib/live/concurrency.js`，按系统 `executor.maxConcurrent`（默认 2）与协同 `budget.maxConcurrent` 取更严上限统计协同与工作流预留，配对尝试只计一次，unknown 继续占用；执行器准入、工作流节点派发、协同自动派发与自动唤醒统一先检查并发池。`CoordinationStore.reconcileReservedRuns` 在引擎加载时把遗留 reserved 记为 unknown 并保留用量占用，`WorkflowStore.claim` 同步把中断的 `collaboration:` 尝试记为 unknown。协调者与成员运行结束后记录连续无进展窗口，连续 3 次（可由 `budget.maxNoProgress` 配置）没有采纳计划、任务成功或阻断问题/冲突解决时暂停协同；操作者显式恢复会重置连续计数。协同详情返回 `budget.maxConcurrent`、`budget.maxNoProgress` 与 `noProgress` 状态。

验证：Host 2217/2217、发布工具 12/12、渲染 780 项通过（另跳过 1 项 UAT 归属夹具）；新增并发池去重/更严上限、真实协同运行竞争、工作流节点等待并发槽、跨台账重启核对、无进展停车与各类进展重置测试；`node --check index.js`、`build-client --check`、`check-keys`、`types`、`check:js` 与完整 gates 通过。未做真实进程强杀、真实并发停止/重启组合或浏览器实测；独立派发的程序任务尚未纳入同一池。
