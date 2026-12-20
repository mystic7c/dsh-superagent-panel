---
type: fix
title: 补全按需岗位生命周期：草案随采纳发布与幂等复用、在用影响预览与版本冻结
---
背景：按需生成的岗位草案、重复内容复用、计划拒绝后的零副作用，以及停用/移除/新版本对在用实例与历史任务的影响边界此前缺少完整实现与验证。

修改点：`lib/live/roles.js` 草案来源/计费字段与未知用量、createRole 规范化摘要复用（仅 active/draft 自定义岗位，旧 Bot 不参与）、影响投影逐条任务与版本预览冻结说明、disable/remove 并发 `expectedVersion` 校验与计费确认幂等；`lib/live/coordination.js` 提案 `requestId`+摘要幂等与重启冲突；`lib/live/engine.js` 协调者采纳发布/计费确认、拒绝零发布与失败清理；客户端岗位库影响/预览弹窗与协同待采纳卡展示来源、复用、消耗、受影响任务与冻结提示，并补中英文案；补充 `lib/live/roles.test.js`、`lib/live/coordination.test.js` 与 `scripts/render-check.mjs` 断言，更新 `docs/pages.md`。

验证：`node --test lib/live/roles.test.js lib/live/coordination.test.js` 全绿；`node --test lib/live/*.test.js` 2539/2539 通过；`node scripts/check-keys.mjs`、`node scripts/build-client.mjs --check`、`node scripts/render-check.mjs` 通过（本碎片提交前由执行器闸门复跑）。
