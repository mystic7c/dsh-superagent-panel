---
type: feat
title: 统一跨入口目标决定请求身份、幂等与跨进程竞争守卫
---
背景：群回复、面板与 API 对同一目标决定各自校验、各自加进程内锁，重试或并发可能重复生效，旧快照/旧码与伪造身份缺少统一留痕与回执。

修改点：新增 lib/live/decision-request.js 统一决定身份（目标、动作、快照、内容摘要、稳定请求键）与守卫：同键同内容返回首次回执且不重复副作用，同键异内容、过期修订/target/计划修订/旧码、跨目标与伪造身份返回 409 并追加拒绝归档；新增 lib/live/decision-lock.js 提供按状态目录的跨进程文件锁，陈旧锁回收使用保险目录与 token 条件删除，避免误删新持有者锁。接入 goals.js、engine.js、coordination.js（含直接 legacy adoptPlan/rejectPlan 回退路径）与 workflow 节点动作；pending 登记在崩溃/提交失败后按领域台账对账，已写回放首次结果、未写仅执行一次、无法确认返回 decision.pending。同步中英文案、客户端冲突/已处理回执、docs/unified-decision-request.md 及浏览器回归断言。

验证：node --test lib/live/*.test.js 2493/2493；重点用例 unified-request.test.js 7/7、unified-request-hardening.test.js 5/5、coordination.test.js、octo-plan-reply.test.js 通过；node --check index.js、node scripts/build-client.mjs --check、node scripts/check-keys.mjs、npm run check:js、npm run types、node scripts/check-method.mjs、node scripts/check-docs.mjs、node scripts/render-check.mjs 均通过。
