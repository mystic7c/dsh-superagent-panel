---
type: feat
title: 声明式普通工单绑定冻结岗位实例
---

背景：工作流与协同已按岗位实例派发，普通工单仍可能落到旧 Bot 选择链，重试时没有稳定的实例身份。

修改点：声明式仓库的普通工单启动时按交付类型创建或复用内置岗位实例，冻结工单、仓库与目标范围；重试使用相同身份。幂等键遇到不同岗位、范围或后端时拒绝复用，标准改派也拒绝跨工单实例。

验证：`node --test lib/live/roles.test.js lib/live/role-guard.test.js` 44/44；`npm run -s check:js` 与完整门禁 `npm run gates`。
