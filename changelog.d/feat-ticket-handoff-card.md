---
type: feat
title: 工单详情新增「任务交接」卡
---

背景：`docs/handoff.md` 提出「面板中的任务交接」——接手的人（换会话、换人审阅）最缺的是同一屏看到「依据哪个契约、
最近一次运行为什么停、候选与交付在哪、还有什么没做、下一步做什么」。此前这些事实分散在需求、改动内容、运行记录与验收里，
要翻四处才能拼出来。

修改点：`client/src/ticket-detail.js` 新增 `TicketHandoffCard`（复用 `ticketView` 的既有投影，不新增 Host 接口）与
`handoffNextStep` / `handoffOpenItems` / `handoffExcerpt`：目标、契约（仓库范围 · 策略版本 · 强度）、最近一次运行
（状态 · run 链接 · 停止原因）、冻结候选、交付 MR 组成事实行，下面接已完成（交接摘要首行 + 改动文件数 + 上一次运行）、
未决（只列要人来做的等待：答问 / 闸门 / 失败 / 未知退出 / 流水线持有 / 待验收）、下一步（工单已交付则说「已验收，无待办」，
不复述运行留下的 nextAction）。卡片插在需求之后、改动内容之前，并加进页头跳转（7 → 8 项）；中英文 key 同步。
`scripts/render-check.mjs` 的 fixture 运行补 `handoff`，新增 4 条断言（位置、事实行、摘要、待验收工单的下一步）并更新跳转计数。
`docs/pages.md`、`docs/handoff.md` 记录卡片现状。

验证：`node scripts/build-client.mjs` 与 `--check`、`node scripts/check-keys.mjs`（1397/562/2003）、`npm run types`、
`npm run check:js`、`node --test lib/live/*.test.js`（1166/1166）、`node --test scripts/release.test.mjs`（12/12）、
`node scripts/render-check.mjs`（524 条 0 失败）全绿；独立实例（`DSH_SUPERAGENT_STATE_DIR=/tmp/sa-handoff-card-dev`，
端口 65306）在真实工单 `tkt_444dd66deb044bf1` 上核对：卡片读作「契约 ml-ebs · octo-pilot-v1 · 明确请求 / 运行 交付时：等待 CI ·
run_ee0c76… 完成 / MR #120 / 已完成 <摘要> / 未决 没有记录在案的等待项 / 下一步 已验收，无待办」。
