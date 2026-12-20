---
type: feat
title: 只读任务并行与写任务现场排队隔离
---
背景：只读任务曾可能复用实施工作树，同现场写任务缺少派发前的持久归属校验与排队，异常退出后占用不可核对。

修改点：新增 `lib/live/site-ownership.js` 持久现场归属台账（跨进程锁、claim/queue/release/promote/recover/reconcile、快照与 requestId 幂等、unknown 保留现场不自动覆盖）；执行器写任务准备前原子 claim/排队，只读任务使用独立 detached 只读现场（`candidate.js` `createReadonlySite` + 清单），记录工单/实例/分支/基线/模式/尝试；引擎启动恢复与队列晋升去重派发；目标投影增加只读 `sites`、`workflow.reconcile-site` 核对动作；驾驶舱验证台账新增现场归属表、等待队列、unknown 核对弹窗及中英文文案，`render-check` 增加归属/排队/unknown/空态/不可用/双语断言；同步 `docs/pages.md`。

验证：`node --test lib/live/site-ownership.test.js lib/live/write-serialization.test.js` 8/8；全量 `node --test lib/live/*.test.js` 2517/2517；`node scripts/check-keys.mjs` OK（2419 literal keys、1585 shared keys、878 Host reason codes）；`npm run check:js` 通过；`node scripts/check-method.mjs` 4/4；`node scripts/build-client.mjs --check` 通过；`node scripts/render-check.mjs` 912/912（新增现场归属断言，0 失败）。
