---
type: fix
title: 跨入口统一目标决定请求身份与并发竞争守卫
---
背景：目标决定（AC/契约确认、计划采纳/拒绝/修订、发现处理、节点动作等）此前分别依赖各入口的请求编号与进程内锁，群回复、面板与 API 对同一决定缺少统一身份与跨进程串行边界；同键异内容、跨目标或过期快照的拒绝留痕不统一，双入口并发需要保证只生效一次。

修改点：新增 `lib/live/decision-lock.js`（stateDir 级跨进程文件锁与进程内队列，过期/死进程回收）和 `lib/live/decision-request.js`（统一请求身份 `{version, goalId, action, snapshot, contentDigest, requestKey}`、规范化语义摘要排除操作者/来源/传输元数据、共享登记 `decision-requests.json`、同键重放/409 冲突/跨目标与伪造目标拒绝、拒绝留痕到 stale-decision）；`lib/live/goals.js` 的 AC 确认、契约/候选确认、节点改派/重试、发现处理、例外、签收接入守卫并保留无 requestId 旧调用兼容与原件重放校验；`lib/live/engine.js` 的计划决定（采纳/拒绝/修订）与群/面板入口收口到同一守卫，计划副作用不重复；补充中英文 `reason.decision.*` 文案并重建 `client/index.js`；在 `docs/reference/goal-contract.md` 记录统一身份、串行边界与错误语义。

验证：`node --test lib/live/*.test.js` 2487/2487 通过（新增 `lib/live/unified-request.test.js` 6 项覆盖统一身份、幂等重放、异内容/过期快照 409 留痕、跨目标与伪造目标、双入口及跨进程并发、计划副作用不重复）；`npm run check:js`、`npm run types`、`node --check index.js`、`node scripts/check-keys.mjs`、`node scripts/build-client.mjs --check`、`node scripts/render-check.mjs`、`node scripts/check-method.mjs` 均通过。
