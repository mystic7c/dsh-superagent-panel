---
type: fix
title: 加固长消息原文分页边界、拒绝签收原子性与原文状态文案
---
背景：长消息原文分页在 `limit=1` 且游标/起始位置落在代理对时可能返回空页并重复游标；验收签收在核对证据前先落盘通过决定原件，失败签收会残留 `decision:'accept'` 记录；原文弹层在加载中或加载失败时仍显示“完整原文”，状态失真。

修改点：`lib/live/coordination.js` 的 `sliceMessagePage` 保证至少推进一个完整码点（代理对不拆分），`messagePage` 拒绝落在代理对中间的游标并返回稳定 400 错误；`lib/live/workflow-store.js` 新增 `commitRecord`，在同一串行事务内先校验、再写不可变原件与索引，失败不残留新原件；`lib/live/goals.js` 的 `acceptWorkflow` 改用 `commitRecord` 原子完成证据复核与签收，拒绝时不产生通过决定记录；`client/src/coordination.js` 仅在原文加载完成且到达末尾时显示“完整原文”，部分加载显示“已加载部分原文”，加载中/失败不显示完整标记，并重建 `client/index.js`。

验证：`lib/live/message-archive.test.js` 新增 `limit=1` 代理对分页推进与非法游标拒绝用例；`lib/live/goals.test.js` 强化失败签收不残留通过决定原件与崩溃孤儿恢复断言；`scripts/render-check.mjs` 新增加载中、首页部分加载、加载失败不显示“完整原文”及到末尾才显示的断言；`node --check index.js`、`node scripts/build-client.mjs --check`、`node scripts/check-keys.mjs`、`npm run check:js`、`node --test lib/store.test.js lib/live/*.test.js`、`node scripts/render-check.mjs` 均通过。
