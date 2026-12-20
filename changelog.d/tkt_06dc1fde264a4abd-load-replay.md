---
type: feat
title: 约定负载压测与重放/故障/越权/多后端组合验证入口
---
背景：产品 UC-LOAD-REPLAY 要求按约定负载（100 目标中 10 活动、每协同 ≤4 成员、12 动态任务、40 条主动消息、同时执行 ≤2）
测量状态/详情读取与停止受理 p95（≤1 秒）并单列实际退出耗时，同时把重放、故障注入、越权与多后端差异场景收进同一入口汇总。

修改点：新增 `lib/live/load-replay.js`（夹具、指标汇总与套件编排）、`scripts/load-replay.mjs`（`--load`/`--suite` CLI，
原子落盘、失败非零退出码）、`lib/live/load-replay.test.js`、`docs/load-replay.md`；`lib/live/engine.js` 仅导出既有
`percentileOf` 复用 nearest-rank 口径。停止受理 `stopAccepted` 与夹具退出 `exit` 分开报告，`exitConfirmed=false`
时 `exitMs=null` 标注未确认；组合套件固定顺序 replay→fault→access→backend，失败定位到 scenarioId/场景/步骤。
不改客户端与版本号，不改 `CHANGELOG.md`。

验证：`node --test lib/live/load-replay.test.js` 8/8 通过；`node scripts/load-replay.mjs --load` 与 `--suite`
均退出码 0，负载观测 100/10/≤4/12/40/2-2，p95 均 ≤1000ms（本机 `--load`：stateRead 1.754ms、detailRead 0.162ms、
stopAccepted 9.876ms，夹具 exitMs 91.084ms；套件 4/4 场景通过）。
