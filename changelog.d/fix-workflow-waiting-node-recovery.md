---
type: fix
title: 环境失败停在 waiting-external 的实施节点在工单恢复跑完后自动推进
---
背景：预算等环境失败把工作流节点停在 `waiting-external` 后，操作者恢复同一张工单并跑完（冻结候选、闸门通过、工单 workflow-held），控制器却只重读 `dispatching/running` 节点或 `run-interrupted` 等待节点，实施节点永远停在旧错误上，复核与候选绑定都不派发。

修改点：`lib/live/workflow-run.js` 的推进器把 `waiting-external` 的 bot 节点（保留 `run-interrupted` 原有路径，排除 `pendingAssign` 与 program 节点）在关联工单离开在飞状态、结果已不是等待时重新求值；非 `run-interrupted` 的等待节点只采纳成功结果，避免失败结果每 tick 重放。同工单恢复不重开新尝试，原工单/run 继续留作审计。

验证：`node --test lib/live/workflow-run.test.js` 101/101；`node --test lib/live/*.test.js` 2183/2183；`node --test scripts/release.test.mjs` 12/12。
