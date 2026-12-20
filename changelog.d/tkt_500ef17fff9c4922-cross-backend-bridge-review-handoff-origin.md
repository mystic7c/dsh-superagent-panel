---
type: fix
title: 收口跨后端桥协调者替换的接手校验与认证 actor 实例绑定
---
背景：跨后端执行桥复核发现协调者替换直接调用协同 `replaceCoordinator`，绕过 `acceptHandoff` 的权限、预算、
预留、幂等回执与计费校验；普通协同消息仍可自选已有 `fromInstanceId` 获得 verified origin，缺少认证 actor
到实例的绑定与跨 peer 冒充反例。

修改点：
- `lib/live/engine.js`：`replaceCollaborationCoordinator` 在切换前调用 `loadHandoffPackage`（透传
  `payload.bridge`、`runId`）走完整 `acceptHandoff` 校验；失败回滚交接加载回执、bridge 接手回执/计费、角色
  变更与交接包，重试幂等只计费一次。新增 `_actorForPeer` 与 `_assertInstanceActorBinding`，普通
  `message.add`、`bridge.exchange-evidence`、`bridge.tool-downgrade` 校验实例 `createdBy` 与认证 actor
  绑定；认证 peer 无绑定实例不得落 operator/verified 来源。目标、实例、协同、计划采纳/修订与任务派单方法透传
  `peer`。
- `lib/live/cross-backend-bridge.js`：新增 `rollbackHandoff` 回滚未提交的接手回执与计费。
- `lib/live/handoff-package.js`：新增 `removeReceipt` 回滚未提交的持久加载回执。
- `lib/live/roles.js`：新增 `restoreInstances`，重放分支接手失败时恢复继任/前任实例快照（含所有权纪元与写撤销刻），
  保证同 `requestId` 重试不被陈旧纪元拒绝。
- `index.js`：目标、实例、协同写路由透传认证 `peer`。
- `lib/live/cross-backend-bridge-wiring.test.js`：补协调者替换越权/篡改预算拒绝、失败原子回滚与重试幂等计费
  反例、重放分支接手失败回滚与重试案例，跨 peer/未认证冒用 `fromInstanceId` 拒绝与本人成功案例，以及真实 HTTP
  路由透传 peer 的冒充反例。
- `docs/cross-backend-bridge.md` 同步替换接手与 actor 绑定规则。

验证：`node --test lib/live/cross-backend-bridge-wiring.test.js lib/live/cross-backend-bridge.test.js
lib/live/roles.test.js lib/live/handoff-package.test.js lib/live/coordination.test.js lib/live/wait-cycle.test.js
lib/live/api.test.js` 175/175 通过；全量 `node --test lib/store.test.js lib/live/*.test.js` 2556/2556 通过；
`npm run check:js`、`node scripts/render-check.mjs`、`node scripts/check-method.mjs` 通过。
