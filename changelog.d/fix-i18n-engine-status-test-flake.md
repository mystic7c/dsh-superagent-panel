---
type: fix
title: 稳定 i18n-engine-status 测试的异步站点刷新清理竞态
---
背景：`lib/live/i18n-engine-status.test.js` 的「backend verification and smoke failures keep reason twins」用例在 `engine.refresh()` 两次调用间触发了未等待的 `flushPromotedSites()` 后台任务，`finally` 里的 `rm(stateDir)` 与后台落盘竞争出现 `ENOTEMPTY`，使 CI `test (22)` / `test (24)` 偶发失败（例如 #308/#309 与文档 PR #311 的检查）。

修改点：该用例在 stub `scheduleAutomation/schedule/scheduleVerify/goalTick` 的同一处补上 `engine.flushPromotedSites = async () => {}`，与 `write-serialization.test.js` 的测试桩保持一致；不改变生产代码。

验证：`node --test lib/live/i18n-engine-status.test.js` 连续 30 次全部通过；`node --test lib/live/*.test.js` 通过。
