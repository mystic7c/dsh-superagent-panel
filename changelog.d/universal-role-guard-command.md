---
type: breaking
title: 岗位权限阻断改由标准任务操作处理
---

背景：旧岗位守卫裁决路由可单独改写工单、协同任务和工作流节点的守卫状态，形成另一条人工改派与终态路径。

修改点：删除 `engine/role-guard/decision` 路由、Engine 裁决方法、裁决字段和客户端表单。保留执行前的结构化岗位权限检查；详情页显示冲突原因、冲突点和快照。普通工单通过标准运行入口指定新实例，校验岗位状态、目标与仓库归属，持久记录改派并按新实例冻结说明重算权限；工作流与协同仍按所属计划改派。旧裁决字段不再参与实例绑定或放行。

验证：`node --test lib/live/role-guard.test.js lib/live/api.test.js` 105/105；`npm run -s check:js`、`node scripts/render-check.mjs` 和 `npm run gates`。
