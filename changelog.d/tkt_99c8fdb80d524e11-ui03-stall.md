---
type: feat
title: 目标投影与驾驶舱显示可靠的 24 小时停滞提示
---
背景：Host 已按最后有效推进判定 24 小时停滞，但只用于群通知；`GET engine/goals` 投影没有该标志，目标行与详情也不显示停滞，操作者只能从「最后活动」自己猜。

修改点：`lib/live/goals.js` 的 `project()` 增加只读 `stall: {active, stage, since}`——资格仅 `state=active` 且未停止，时钟取最后一条活动/`updatedAt`（未知或未来不报），恰好 24 小时算停滞，阶段取工作流第一个未成功节点的 `lifecycleStage`、否则 `goal.phase`；每次读取重算，不读写 `lastReportAt`/`lastStallKey`，不写 `goals.json`、不发消息，投影里不放随墙钟变化的数字。`client/src/cockpit.js` 在目标行状态格与详情头部（「最后活动」旁）中英显示停滞时长与阶段/轮次，行用 `aria-describedby` 暴露给读屏；旧 Host 无 `stall` 或 `active=false` 时不显示，客户端不自行判 24h。构建产物 `client/index.js` 与 `.map` 同步。

验证：新增 `lib/live/ui03.test.js` 16 项（AC-UI03-01）覆盖边界、状态资格、未知/未来时间、工作流阶段、通知节流独立、恢复清除、只读与 30 秒轮询稳定；`scripts/render-check.mjs` 新增 AC-UI03-02/AC-UI03-03 真实 DOM 断言（中英行/详情、`aria-describedby`、复读保留、旧 Host、恢复清除、台账读取失败独立、无重复标记），使用自带 fixture 全量 584 项通过并输出 `PASS AC-UI03-02`/`PASS AC-UI03-03`。
