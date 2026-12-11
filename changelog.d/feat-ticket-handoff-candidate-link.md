---
type: feat
title: 任务交接卡：冻结候选直接打开精确差异
---
背景：任务交接卡已把目标、契约、最近一次运行、冻结候选、交付、未决与下一步放到同一屏。按真实 C1 状态快照
`tkt_8bf445bf938d4ea4` 的最新 Run `run_9b8017dee06b49b4`（候选 `cand_4d835131806e0392`）核对时，卡片只显示候选 commit
文本：接手人仍要先翻到运行记录，再点「审阅候选差异」。同一张卡的闸门、答问、失败、验收未决项已经能跳到对应区块，
缺的是候选这一条精确入口。

修改点：`client/src/ticket-detail.js` 的 `TicketHandoffCard` 把冻结候选的 commit 改成可点的文本链接，点击调用
`onReviewCandidate`；`TicketDetail` 接到既有的 `openDiff(undefined, run)`，与运行记录里的「审阅候选差异」共用同一条
`GET engine/ticket/:id/diff?runId=…&candidateId=…` 请求，不新增 Host 接口。`docs/pages.md`、`docs/handoff.md` 同步卡片现状，
交接页顺带把 #167/#168/#170 已合入、当前无开放 PR 的事实写回。

验证：`node scripts/build-client.mjs` 与 `--check`、`node scripts/check-keys.mjs`（1397/562/2003）、`npm run types`、
`npm run check:js`、`node --test lib/live/*.test.js`（1166/1166）、`node --test scripts/release.test.mjs`（12/12）、
`node scripts/render-check.mjs`（526 条 0 失败，1 项 UAT 夹具跳过）全绿。新增断言覆盖：交接卡出现标题为「审阅候选差异」的
候选按钮；点击后请求精确到 `tkt_demo_failed` 的 `run_demo_candidate` / `cand_demo1`。本轮未启动真实 DSH 实例；
真实 C1 状态只作只读快照核对，未新增模型调用或外部交付。
