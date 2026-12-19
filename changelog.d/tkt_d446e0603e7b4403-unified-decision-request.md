---
type: fix
title: 跨入口统一决定请求身份、幂等回执与并发守卫
---
背景：AC 确认、契约确认、计划采纳/修订/拒绝、发现处理、槽位核对、补证与验证导入等目标决定此前分散在面板、群回复与 API 入口，部分入口缺少稳定请求键、目标快照或并发串行边界；缺键/缺快照 fail-open、伪造身份未被拒绝留痕，双入口并发或崩溃后重试可能重复生效。

修改点：
- 新增 `lib/live/decision-request.js` 统一版本 1 决定身份（目标、规范动作、按动作快照、内容摘要、稳定请求键），同键同内容幂等返回首次回执，同键异内容/跨目标/伪造身份/缺键/缺快照/过期修订或旧码统一 409 并追加写 `stale-decisions.json` 归档；操作者与来源只取服务端可信上下文。
- 新增 `lib/live/decision-lock.js` 进程内队列加 `decision-requests.lock` 跨进程锁（PID 存活与超时回收、长请求不被抢占）；`decision-requests.json` 以 pending/committed 登记并在锁内对账崩溃遗留请求，已提交结果重放不重复执行副作用。
- `goals.js`、`engine.js`、`index.js` 将 AC/补证/契约/候选/例外/签收/发现/节点/槽位核对/验证导入及群回复决定统一接入守卫；`coordination.js` 计划决定通过共享守卫串行，重放不重复创建成员/任务实例；同步适配既有测试夹具与断言，新增 `unified-request-hardening.test.js` 覆盖 fail-closed、遗留入口、pending 对账、锁超时与旧码归档。
- 面板 `cockpit.js`/`coordination.js` 为同一意图保留稳定 requestId，内容或快照变化才换新键；补齐 workflow.confirm/workflow.decide 请求键、409 保留草稿并刷新核对、回执与重放（非新生效）文案；新增 `docs/unified-decision-request.md` 并在文档索引链接。

验证：`node --test lib/live/*.test.js` 2490/2490 通过；`node --test lib/live/unified-request.test.js lib/live/unified-request-hardening.test.js` 9/9 通过；`node --test scripts/release.test.mjs` 12/12 通过；`node --check index.js`、`node scripts/build-client.mjs --check`、`node scripts/check-keys.mjs`、`npm run check:js`、`npm run types`、`node scripts/check-method.mjs`、`node scripts/check-docs.mjs`、`node scripts/render-check.mjs` 均通过。
