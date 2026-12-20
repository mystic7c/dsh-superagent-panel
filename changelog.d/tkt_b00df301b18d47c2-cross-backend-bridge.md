---
type: feat
title: 跨后端受控执行桥与证据交换（UC-CROSS-BACKEND-BRIDGE）
---
背景：DSH 与 CLI 后端交换证据、调整计划、工具缺失降级、取消/未知退出与换后端接手缺少联合受控路径，容易越权或重复计费。

修改点：新增 `lib/live/cross-backend-bridge.js`（任务包校验/摘要、来源绑定证据交换、工具策略、unknown 占位与显式核对、交接接手权限/预算/幂等计费）与 durable 台账；接入 `executor.js` 派单前校验与退出未知占位、`coordination.js` 消息 origin 版本落账、`engine.js` 普通协同消息与桥动作的来源/目标防伪及只读视图、交接加载的接手核对；新增 `client/src/bridge.js` 桥视图与 zh/en 文案（含网络权限 none 文案修正）并重建 `client/index.js`；补 `docs/cross-backend-bridge.md`、生产接线反例测试与渲染可访问性断言。

验证：`node --test lib/live/*.test.js` 2552/2552 通过（含 `cross-backend-bridge.test.js` 与 `cross-backend-bridge-wiring.test.js`）；`npm run check:js`、`node scripts/check-keys.mjs`、`node scripts/build-client.mjs --check`、`node scripts/render-check.mjs`（920 项断言）、`node scripts/check-method.mjs` 均通过。
