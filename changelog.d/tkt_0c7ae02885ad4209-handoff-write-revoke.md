---
type: fix
title: 交接后旧身份写隔离统一守卫与所有权代号校验
---
背景：复核发现实例被撤销写入权（writeRevokedAt）后，activate、scope.bind、rename、task.add 仍可写入，且未校验 expectedEpoch，违反“原实例退出/停止或移交后旧身份不能再写、所有写入校验当前身份+代号”。

修改点：lib/live/roles.js 新增统一写入口守卫 _assertInstanceWritable，activate / scope.bind / rename / task.add / task.update / run.record 统一拒绝已退出、待改派或 writeRevokedAt 实例（409 roles.instance-revoked）并校验 expectedEpoch（409 roles.stale-owner）；replace 在幂等重放分支后同样拒绝被撤销身份与过期代号；lib/live/handoff-package.test.js 新增回归测试覆盖旧身份各写入动作拒绝、过期代号拒绝与当前代号成功写入。

验证：node --test lib/live/handoff-package.test.js lib/live/roles.test.js 27/27；node --test lib/store.test.js lib/live/*.test.js 2509/2509；node --check index.js、node scripts/build-client.mjs --check、node scripts/check-keys.mjs、npm run types、npm run check:js、node scripts/render-check.mjs、node scripts/check-method.mjs 均通过。
