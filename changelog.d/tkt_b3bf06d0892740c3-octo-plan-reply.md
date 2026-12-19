---
type: feat
title: 群内计划决定回复协议与双入口竞争
---
背景：待采纳计划修订此前只能在面板采纳/拒绝，Octo 群内没有统一的计划决定回复协议与请求身份，群与面板并发决定、重复投递与拒绝路径缺少权威约束。

修改点：新增 `lib/live/plan-reply.js` 纯函数协议（`PL-XXXX` 稳定码、编号/稳定码+必填修订 `rN`+动作+理由解析、歧义与来源可信引用/转发字段识别、通知与回执文案）；`lib/live/coordination.js` 新增统一 `decidePlan`/`preflightPlanDecision`/`auditPlanReply`/`markPlanReceipt`，维护不可变 `planDecisions`、请求身份/消息身份幂等与异输入 409、首条有效决定竞争、`revision-requested` 语义与回执状态，保留旧 `adoptPlan`/`rejectPlan` 兼容；`lib/live/engine.js` 将 `candidateOfSync`/`candidateOf` 的 raw/payload 引用转发字段保留至 `handlePlanReplyCommand`，新增 `plan.revise` 与 Octo 直发命令处理（先于 intake、可信字段鉴权、目标群绑定、缺 rN/旧修订拒绝、通用拒绝回执、回执独立投递），新提案在绑定群发送 `renderPlanNotice` 通知，面板/群/自动采纳/等待链与恢复共享同一提交锁与前置校验，输家无实例/任务副作用；`index.js` 冲突错误透传 `planDecision`；`client/src/coordination.js` 待采纳卡新增「要求修改」（必填理由、长文本换行）、三动作提交锁定、requestId 持久化、冲突决定者/时间提示与 `aria-live=polite` 结果播报，补中英文词条并重建 `client/index.js`；同步 `docs/pages.md` 与测试。

验证：见 PR 检查（`node --test lib/live/*.test.js`、`node scripts/check-keys.mjs`、`node scripts/build-client.mjs --check`、`node scripts/render-check.mjs`、`npm run check:js`、`npm run types`）。
