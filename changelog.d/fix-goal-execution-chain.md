---
type: fix
title: 修复目标自举与执行闭环在真实工单中暴露的问题
---
背景：执行 G-000021 的起草工单时发现：目标「自动推进」仍要在建起草工单、放行闸门、修复 CI、合并、核对与验收处人工逐一点击；规格起草只修了表头，多段 AC 编号不被默认规则识别；探测读本地工作树而非 `origin/<baseBranch>`，本地停在功能分支时误判已合并的规格；`spec.draft` 复用未排除 `deploy-pending`；交付型目标的验收判定在规格仍 parse-error、AC 为 0 时也会把目标置为完成并误报「范围内 AC 都有通过证据」；起草工单正文只列前 3 条缺口导致数据行缺列与编号问题未被修复。

修改点：
- `lib/live/specs.js`：默认 AC 编号规则接受多段编号（`AC-AGENT-DEL-001`、`AC-AR-RCPT-002-001`），并导出规则文本供起草正文引用；数据行不是六列时按实际列数报错；`probeSpecRepo` 优先读取集成分支 `origin/<baseBranch>`（再本地分支 ref，最后回退工作树）的已提交规格树，按 ref sha 缓存结果。
- `lib/live/engine.js`：`spec.draft` 工单正文列出全部探测缺口、编号规则与数据行六列要求；复用判断把 `deploy-pending`/`deploy-failed` 视为起草已完成；`autoRun` 打开且未暂停派发时自动派发新建或复用的排队起草工单。新增 `autoAdvanceGoalTickets`（随 15 秒调度，仅 `executor.autoRun` 下的活跃目标工单）：自动放行失败闸门（需 `allowPush`，超时不放行，每单最多 2 次）、CI 失败追加失败项修订并重跑 worker（需 `allowPush`，同 head 最多 2 次、每单累计 4 次）、解除自动核对预算停放后重新核对 CI/UAT/MR（60 秒节流）、交付后自动验收；每步记录在工单 `autoAdvance`。
- `lib/live/goals.js`：目标处于规格自举阶段或当前规格解析失败时不再被规格起草工单的合并/部署判定完成（不写 deploy/verdict 活动）；交付型判定完成时写入独立的 `goals.activity.verdict-delivery` 文案与 `goals.next.done-delivery` 下一步文案，不再声称范围内 AC 都有通过证据。
- `client/src/cockpit.js`、`client/src/i18n.js`：自举卡第一步显示起草工单链接，点击直达工单抽屉；补充 `goals.activity.verdict-delivery` 中英词条；重建 `client/index.js` 与 source map。
- 测试与文档：`specs.test.js`、`engine-goals.test.js`、`goals.test.js`、`render-check.mjs` 增补对应断言；`docs/pages.md`、`docs/reference/goal-contract.md`、`docs/self-development.md` 同步规格探测、自动推进与完成判定说明。

验证：
- `node --test lib/live/*.test.js`：1967/1967 通过；`node --test scripts/release.test.mjs`：12/12 通过。
- `node scripts/check-keys.mjs` 通过（1530 literal / 1144 shared / 2201 page-local / 582 Host reason codes）；`node --check index.js`、`npm run types`、`npm run check:js`、`node scripts/build-client.mjs --check` 通过。
- `node scripts/render-check.mjs`：665 项通过、1 项既有跳过、0 失败（含自举卡起草工单入口断言）；`node scripts/gates.mjs`：14/14 通过（237.6 秒）。
