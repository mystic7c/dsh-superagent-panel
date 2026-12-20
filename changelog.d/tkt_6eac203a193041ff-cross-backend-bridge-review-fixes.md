---
type: fix
title: 收口跨后端执行桥的权威身份、交接校验与可访问性
---
背景：跨后端执行桥复核发现任务包身份仍信任 payload 自报、`reconcile` 用了错误的预留键、默认交接包跳过
核心校验且可按 run 重复计费、工具降级使用未入账任务包与错误错误码，以及降级确认/错误聚焦/对话框键盘
可达性缺少生产断言。

修改点：
- `lib/live/engine.js` 身份来源只取服务端登记的任务包与权威 run/instance/role 记录，普通协同消息也写入
  `origin` 并拒绝声明伪造身份；`reconcile` 改用 `attempt.reservationId`；`loadHandoffPackage` 强制走
  `acceptHandoff` 校验默认交接包，重复加载同摘要/同 run 幂等、异 run 返回冲突；工具降级要求任务包已入账且
  权限为子集，确认码统一为 `bridge.tool.downgrade-confirm`。
- `index.js`/`lib/live/decision-request.js` 身份黑名单补 `instanceId`/`runId`，仅对既有的读回执/列表类
  协同动作保留 `instanceId` 成员寻址；`lib/live/executor.js` 移除不存在的工具清单注入并修正降级错误码；
  `lib/live/roles.js` 生成持久交接包时写入默认权限与预算预留上下文。
- `client/src/bridge.js` 将降级确认与显式核对拆为独立 `role=dialog`（焦点陷阱、Escape 关闭并还原焦点），
  未确认前不提交，错误出现后聚焦首个可操作控件（加载错误聚焦重试）；`scripts/render-check.mjs` 补相应断言。
- `docs/cross-backend-bridge.md` 同步校验、接手与可访问性语义。

验证：`node --test lib/store.test.js lib/live/*.test.js` Host 2553/2553；桥接单测与生产接线测试 14/14；
`node scripts/render-check.mjs` 通过；`node --check index.js`、`build-client.mjs --check`、`check-keys.mjs`、
`npm run check:js` 均通过。
