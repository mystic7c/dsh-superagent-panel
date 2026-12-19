---
type: fix
title: 补齐互等解除的计划修订授权、恢复幂等、未知核对与面板冲突/损坏态
---
背景：复核发现互等解除的改派/打破依赖/终止未完全复用计划修订授权、必需任务与在飞守卫；恢复 outbox 缺少锁与持久幂等，resume 未推进恢复，unknown 无核对入口；面板缺少引用链接、禁用原因、409 冲突与台账损坏失败关闭展示。

修改点：coordination/engine 补齐解除快照与计划版本校验、必需任务/在飞守卫、outbox 串行锁与重启幂等、resume 恢复推进及 unknown 核对 `wait.reconcile`；面板新增任务/实例/工单/消息引用入口、禁用原因明示与本地化、陈旧冲突重载及损坏台账告警；补充并发/重启/陈旧/权限/防伪造测试与 render-check 断言；重建 client/index.js。

验证：node --test lib/live/*.test.js 2406/2406；node --test lib/live/wait-cycle.test.js 6/6；node scripts/render-check.mjs 退出码 0；build-client --check、check-keys、check-method、check:js、node --check index.js 通过。
