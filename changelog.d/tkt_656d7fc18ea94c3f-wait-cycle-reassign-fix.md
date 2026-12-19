---
type: fix
title: 修复依赖互等环改派失败、部分 obsolete 副作用与同请求重放不续跑
---
背景：复核发现依赖互等环把改派投影为可用但新计划必然因依赖成环失败；改派继任任务换 key 后其它任务 dependsOn 悬空；提案失败前旧实例任务已被标 obsolete；同 requestId 重放不重试 failed outbox，解除与一次性恢复无法完成。

修改点：coordination 增加计划依赖环检测，依赖互等时投影禁用改派并以 409 拒绝且不落决定；engine 改派继任任务沿用旧任务 key 作为新任务 key 以重连依赖，旧任务 obsolete 移到新计划提案成功之后执行；解除路由同 requestId 重放继续执行未完成 outbox，unknown 步骤作为顺序屏障不盲重试；补齐中英文禁用原因词条与 render-check 断言，新增回归测试并重建 client。

验证：node --test lib/live/wait-cycle.test.js 11/11。
