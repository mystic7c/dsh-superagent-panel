---
type: fix
title: 引擎停止等待在途现场队列恢复，避免测试清理竞态
---
背景：`refresh()`/`start()` 以 `void flushPromotedSites()` 触发后台现场队列恢复，测试清理在后台仍持有
`sites.lock` 时删除临时 stateDir，偶发 `ENOTEMPTY` 导致 Host tests 在 CI 失败（AC-LOAD-REPLAY-03 回归）。

修改点：`Engine.stop()` 返回在途 `flushPromotedSites` 的收敛 Promise（无在途任务时立即完成，调用方可选 `await`）；
`engine.test.js` 补「stop 等待在途现场队列恢复」回归用例并等待 stop 后再清理；`i18n-engine-status.test.js`
在删除临时目录前 `await engine.stop()`。不改业务语义，不改客户端。

验证：`node --test --test-name-pattern "stop waits for an in-flight" lib/live/engine.test.js` 通过；
`node --test lib/live/i18n-engine-status.test.js` 连续 15 次通过；完整 Host 测试 2535/2535 通过，配置/类型/文档/渲染/
发布工具闸门均通过。
