---
type: fix
title: 交接包跨台账回滚收敛与同工单新 Run 恢复闭环
---
背景：复核发现协调者替换在跨 roles/coordination 失败时可能遗留旧身份已退出与孤儿交接包，同 requestId 重试会重复创建继任实例；同工单新 Run 继任只绑定 packageRef，未从交接包加载恢复上下文、未决项与余额占用。

修改点：RoleStore 增加未提交包清理、旧实例快照回滚、未提交继任实例移除与冲突保护，instanceAction 失败时清理未提交交接包；Engine.replaceCollaborationCoordinator 识别已提交替换的同 requestId 重放并复用继任与包，替换或创建任一步失败时回滚旧身份/继任实例并仅在回滚成功时清理未提交包，失败回滚保留包供重放收敛；executor 同工单新 Run 生成包后调用 loadHandoffPackage 恢复，持久化 run/ticket.handoffRestored 并将绑定、任务上下文、未决项、发现、决定、证据、原预算预留引用与“无法核对”缺口注入 worker 上下文；补充中英文 roles.replace-conflict reason 文案并重建 client/index.js；新增复核回归测试覆盖跨台账失败回滚、同 requestId 重试单实例收敛、已退出旧协调者重放、角色保存失败无半包与 executor 恢复闭环。

验证：node --test lib/live/handoff-package.test.js 13/13；node --test lib/live/coordination.test.js lib/live/roles.test.js 67/67；node --test lib/store.test.js lib/live/*.test.js 2508/2508；npm run types、npm run check:js、node --check index.js、node scripts/build-client.mjs --check、node scripts/check-keys.mjs、node scripts/check-method.mjs、node --test scripts/release.test.mjs（12/12）、node scripts/render-check.mjs 均通过。
