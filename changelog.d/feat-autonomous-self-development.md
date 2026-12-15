---
type: feat
title: 目标级自主推进：无人值守跑完自开发工作流闭环
---
背景：目标级工作流此前在契约确认、候选绑定、逐 AC 证据、合并验收等节点仍停下等人，无法用面板自主完成自开发目标；自举目标在规格合入后也不会接上工作流。

修改点：新增目标级 `autonomy` 显式开关与启动预检（仓库/工作流/规格/执行器/推送/合并/Bot/闸门/GitHub 凭据），阻断项拒绝启动与开启（`openGoal`、`goal.autonomy`、`goalDraft` 返回 `preflight`）；工作流控制器在自主目标上自动落审计的契约范围确认（`confirmWorkflowScope`，不伪造 target、规格漂移即停）、实施冻结候选后自动 `bindWorkflowCandidate`（不升修订）、复核与闸门通过后为非人工 AC 写 judge 验证记录（证据指向落盘摘要，人工 AC 仍停等人）；`pr-ready` 自动合并在目标显式暂停自主推进时不再执行；`spec.draft` 在自主自举目标开目标时自动创建并派发，规格合入解析后同一目标自动挂接工作流；新增 `goal.autonomy` 与 `goal.resume` 动作；驾驶舱新增自主推进条（节点进度、当前/等待节点、暂停/恢复）、新建目标确认卡的自主推进开关与预检清单、停驶页「恢复目标」；新增 Host 错误/活动代码的中英文词条与样式，重建 `client/index.js` 与 source map。

验证：`node --test lib/live/*.test.js` 1976/1976；`node --test scripts/release.test.mjs` 12/12；`node scripts/render-check.mjs` 668 项通过、1 项既有跳过、0 失败（含新建目标自主推进开关/预检、工作流自主推进条与暂停动作断言）；`node scripts/check-keys.mjs`（1545 literal / 1156 shared / 2219 page-local / 594 Host reason codes）；`node --check index.js`、`npm run types`、`npm run check:js`、`node scripts/build-client.mjs --check` 通过；`node scripts/isolated-verify.mjs` PASS（Chrome headless，console 0 错误）；`node scripts/gates.mjs` 14/14（239.1 秒）。`lib/live/autonomy.test.js` 9 项覆盖自动契约确认、候选绑定、AC judge 证据可读性、自举接工作流、预检阻断与开启、自动起草与恢复。
