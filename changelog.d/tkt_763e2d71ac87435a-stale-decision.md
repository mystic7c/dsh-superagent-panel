---
type: fix
title: 换版失效与迟到归档补齐 Engine 守卫、共享归档与客户端 409 交互
---
背景：复核发现迟到协同消息未经过 stale 守卫且 stale 时仍按成功返回；GoalStore 与 CoordinationStore 各自持有归档实例导致写入丢失且 API 筛选不全；首次确认 target 即产生失效事实与阻塞待办；绑定候选未递增契约 revision；迟到验证导入返回 400；客户端协同侧缺少 stale 归档与 409 交互。

修改点：`lib/live/stale-decision.js` 按归档文件路径共享同一 `StaleDecisionArchive` 实例与写入队列；`lib/live/engine.js` 将 `message.add` 显式版本绑定接入 stale 守卫（含仅旧 target），迟到消息只归档并返回 409、不写拒绝事件不改当前状态，`coordination/stale-decisions` 路由补全 scope/goal/target/inputKind/requestId/messageId/status/versionKey/planId/planRevision/contractRevision 筛选；`lib/live/coordination.js` 计划决定/回复/消息的旧 target 同样归档 409；`lib/live/goals.js` 首次确认不生成失效事实、`bindWorkflowCandidate` 递增 revision、迟到验证导入返回 409；`client/src/coordination.js` 增加只读迟到归档表（>3 条折叠、aria-expanded、长 ID 换行）、失效摘要与 409 交互（保留草稿、清除旧勾选、禁用提交、刷新后聚焦 role=alert、手动重试），补齐中英文 i18n 与 render-check 断言，重建 `client/index.js`。

验证：`node --test lib/live/*.test.js` 2449/2449 通过；`node scripts/render-check.mjs` 852 项通过、0 失败；`node scripts/check-keys.mjs` 通过；`node scripts/build-client.mjs --check` 通过；`npm run check:js` 通过；`node scripts/check-method.mjs` 通过。
