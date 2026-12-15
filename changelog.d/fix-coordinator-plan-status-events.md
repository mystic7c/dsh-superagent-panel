---
type: fix
title: 修正协同计划等待状态与事件收口
---
背景：在独立端口隔离 DSH 实例上用真实浏览器走查「成员 → 协同」全流程时发现：计划任务的 `waiting`（等待前置）状态未纳入任务状态校验与面板选项，依赖未就绪时下拉框会显示为「待安排」；成员建议处理后及协同关闭后，关联的待处理事件仍停留在待处理队列。

修改点：`lib/live/coordination.js` 将 `waiting` 纳入计划任务状态常量；`resolveSuggestion` 把对应 `member.suggestion` 待处理事件标记为已处理；关闭协同（`status.set closed` 与接受结论）时收敛剩余待处理事件；`client/src/coordination.js` 增加「等待前置」中英文案、色调与状态选项；`scripts/render-check.mjs` 补等待状态断言；新增本碎片并同步 `docs/handoff.md` 的真实浏览器走查记录。

验证：`node --test lib/live/coordination.test.js` 4/4（新增建议事件收敛与关闭后待处理事件为 0 断言）；真实隔离随机端口 + ego-browser 走查通过（新建协同 → 起草/提出/采纳计划 → 任务完成自动就绪后继 → 唤醒/完成唤醒 → 替换协调者交接 → 成员直接交流 → 建议接受 → 结论提交/验收关闭，API 回读一致）；`node scripts/render-check.mjs` 687 项通过、1 项既有跳过、0 失败；`node scripts/check-keys.mjs`（1844 literal / 1230 shared / 2606 page-local / 668 Host reason codes）；`node scripts/isolated-verify.mjs` PASS；`node scripts/gates.mjs` 14/14 通过（250.2 秒）。
