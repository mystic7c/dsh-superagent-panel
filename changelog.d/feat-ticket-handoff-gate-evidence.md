---
type: feat
title: 任务交接卡增加闸门摘要与验收证据行
---
背景：交接卡已经能打开冻结候选、下一步和原 Run，但「闸门是否通过」「验收证据是否存在」仍要往下翻到对应区块。
接手人判断能否推进时，这两项和候选同样关键；卡片承诺「每条事实都带能追溯的来源」，闸门与证据也应在一屏内说明。

修改点：`client/src/ticket-detail.js` 的 `TicketHandoffCard` 新增两行：
- **闸门**：待决定时显示闸门名；有结果时按退出码/超时统计「通过 / 未通过」，并带「查看闸门结果」跳到闸门区块。
- **验收证据**：汇总合并状态（目标分支已合入）、UAT 可达性与状态码、构建是否变化，并带「查看验收证据」跳到验收卡。
没有闸门结果或不含这些证据时对应行不渲染，避免用空话占位；完整明细仍由既有区块和卡片承载。
`docs/pages.md`、`docs/handoff.md` 同步。

验证：`node scripts/build-client.mjs` 与 `--check`、`node scripts/check-keys.mjs`（1407/562/2013）、`npm run types`、
`npm run check:js`、`node --test lib/live/*.test.js`（1166/1166）、`node --test scripts/release.test.mjs`（12/12）、
`node scripts/render-check.mjs`（537 条 0 失败，1 项 UAT 夹具跳过）全绿。新增断言覆盖：交接卡出现「2/2 通过」与
「已合入目标分支 · UAT 可访问」摘要；点「查看闸门结果」切到闸门结果，点「查看验收证据」切到验收卡。
未启动真实 DSH 实例，证据来自固定夹具。
