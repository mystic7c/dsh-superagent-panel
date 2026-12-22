---
type: perf
title: 驾驶舱轮询复用已读的工作流验证快照，避免反复扫描终态台账
---
背景：驾驶舱每 15 秒拉取一次全部目标，即使目标是 done/stopped，也会重新从磁盘读取并校验整份工作流台账；同时每轮定时 tick 又重复扫描一遍，几十个历史目标累积成上千次文件读取，导致页面轮询和宿主 CPU 持续抖动。

修改点：`lib/live/goals.js` 记录已由只读快照完整读过的目标及其原始验证记录，定时 tick 对终态/排队目标复用记录快照重新检查证据可用性，不再重复扫描台账；证据缺失仍会从验证进度中扣除。`lib/live/engine.js` 的 `readGoalsView({ cached: true })` 复用这份缓存，缺失时仍回退读取，默认调用保持原有权威全量刷新；`index.js` 支持 `GET engine/goals?cached=1`。`client/src/cockpit.js` 与 `client/src/settings.js` 仅周期轮询带 `cached=1`，用户点“刷新状态”和页面手动 reload 仍走无参数权威路径；并重新构建 `client/index.js` 与 sourcemap。

验证：`node --test lib/live/engine-goals.test.js lib/live/unknown-workflow-template.test.js lib/live/workflow-e2e.test.js` 及 `lib/live/goals.test.js` 中终态签收后删除证据的回归用例通过，覆盖终态 evidence 复检、缓存轮询和缺失快照回退；`scripts/render-check.mjs` 验证手动刷新立即走权威路径。真实状态副本上缓存轮询 7–11ms，权威刷新 137ms/CPU 227ms，且缓存返回的 `sites` 等字段与全量刷新同为 revision 26、payload 3,184,118 bytes。
