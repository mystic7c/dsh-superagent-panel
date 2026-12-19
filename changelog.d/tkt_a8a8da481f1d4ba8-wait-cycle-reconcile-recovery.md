---
type: fix
title: 修复互等解除恢复顺序，补齐 unknown outbox 核对闭环与并发/重启测试
---
背景：复核发现 unknown 终止步骤后 resume 被提前标记 done、wait.reconcile 完成后不再推进恢复；解除决定与 outbox 执行之间缺少统一串行锁与唯一键守卫；面板缺少 unknown outbox 与 `wait.reconcile` 核对入口，测试未覆盖并发、重启 pending/failed 续跑与 API peer 防伪造。

修改点：engine 将解除决定与 outbox 执行、核对与恢复推进纳入同一协同锁；outbox 恢复按序执行，unknown/failed 后续步骤保持 pending，核对后继续推进剩余步骤；coordination 拒绝重复决定 ID/outbox key 并校验台账引用；面板新增恢复步骤列表、unknown 退出未确认提示、核对弹窗与 aria-live 回执/失败告警及中英文词条；补并发解除、重启续跑、核对后恢复、API 操作者防伪造测试与 render-check 断言；重建 client/index.js。

验证：node --test lib/live/wait-cycle.test.js 9/9；node scripts/render-check.mjs 退出码 0；build-client --check、check-keys、check:js 通过。
