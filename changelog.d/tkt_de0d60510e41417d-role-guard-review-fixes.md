---
type: fix
title: 修正只读守卫的工作流 scaffold 误拒与协同改派目标执行语义
---
背景：复核发现工作流节点 controller 生成的 scaffold 标题/正文含写动词时会误拒只读岗位的正常调查节点；工单改派到可写实例后协同执行仍使用旧只读实例与旧 deliverable，导致目标实例无法进入执行选择或改派写任务重判失败。

修改点：`lib/live/role-guard.js` 将 scaffold 字段排除出任务文本判定（保留无任务文本的结构化报告任务放行，并使临时提示读写混合冲突可确认）；`lib/live/engine.js` 工单改派同步更新协同关联实例并清除旧实例任务引用，工单/协同改派按目标实例冻结说明或结构化 deliverable 重算守卫；`lib/live/executor.js` 优先按改派目标实例解析协同 Bot 并修正实例任务回写；`lib/live/role-guard.test.js` 补齐 scaffold 双向断言、协同任务/工单改派真实派发与执行态断言。

验证：`node --test lib/live/*.test.js` 2435/2435；`node --test lib/live/role-guard.test.js` 24/24；`node scripts/render-check.mjs`、`node scripts/check-method.mjs` 通过。
