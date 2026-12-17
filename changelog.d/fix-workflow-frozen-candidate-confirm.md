---
type: fix
title: 确认候选版本前显示冻结候选并预填完整提交
---
背景：工作流目标把被测版本绑到实施冻结的候选提交上，但「确认候选版本」弹窗只有一个空白输入框，目标投影也不带候选信息；用户只能去工单抽屉找 10 位短码，而后续复核/交付按完整 SHA 全等匹配，短码或候选 id 会静默对不上。

修改点：`lib/live/goals.js` 的工作流投影新增 `candidate`（implement 节点的 `outputs.candidate` 优先，节点停在等待外部时回退到关联工单的 `workflowHold.candidate`），只暴露 id、完整 commit、tree/digest/baseSha 与来源节点/工单；`client/src/cockpit.js` 在验证台账候选字段旁展示「冻结候选 id · 完整提交 · 来自工单」，未绑定或与当前 target 不同时可见，「确认候选版本」弹窗打开时预填该完整提交并说明可改；新增中英文词条；`docs/pages.md` 同步。

验证：`node --test lib/live/goals.test.js` 148/148；`node --test lib/live/*.test.js` 2183/2183；`node --test scripts/release.test.mjs` 12/12；`node scripts/render-check.mjs` 775/775（另 1 项既有跳过，含冻结候选展示、弹窗预填与提交完整 SHA 断言）；`node scripts/check-keys.mjs` 通过（2041 literal / 1260 shared / 2984 page-local / 697 Host reason codes）；`npm run types`、`npm run check:js`、`node scripts/build-client.mjs --check`、`node scripts/check-method.mjs` 通过；`node scripts/gates.mjs` 15/15（291.1 秒）。
