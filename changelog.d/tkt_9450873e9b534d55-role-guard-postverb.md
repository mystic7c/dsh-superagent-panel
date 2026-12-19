---
type: fix
title: 补齐只读守卫对后置动词与“把”字写指令及结构化 report 写描述的判定
---
背景：第三轮复核发现只读守卫对“把登录问题修复一下 / 把代码改了 / 把测试补一下 / 把样式更新为蓝色”等后置动词或“把”字写任务缺少识别，结构化 report 夹带写描述时仍可能走 report+readIntent/structuredTask 放行路径。

修改点：`lib/live/role-guard.js` 扩展中文写指令模式，覆盖“把…动词”与“对象+动词+补语/时态”后置表达及常见变更动词，歧义与未分类变更语气统一归入 `role_guard_review_required`，写任务在标题/正文仍按 `role_guard_readonly_write` 拒绝、在临时提示/说明中转未决；收紧英文变更语气匹配避免误伤工作流节点标识 `implement`，并保留结构化 report 任务无写信号时正常放行。`lib/live/role-guard.test.js` 新增后置动词、“把”字写指令、结构化 report 夹带写描述与中英文未分类变更语气断言共 1 项（16 项全过），补齐 sanitize 回归覆盖。

验证：`node --test lib/live/role-guard.test.js` 16/16；`node --test lib/live/*.test.js` 2427/2427；`node --check index.js`、`node scripts/build-client.mjs --check`、`node scripts/check-keys.mjs`、`npm run check:js`、`node scripts/render-check.mjs` 均通过（未改 client/src，无需重建 client/index.js）。
