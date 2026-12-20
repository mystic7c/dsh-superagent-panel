---
type: fix
title: 跨后端桥任务包校验强制要求 digest 必填
---
背景：复核发现 `validateTaskPackage` 的必填字段检查跳过了 `digest`，缺少 digest 的任务包会被判为合法，
违反 schemaVersion=1 必填字段与“缺字段默认拒绝”契约。

修改点：
- `lib/live/cross-backend-bridge.js`：`fieldErrors` 对 `REQUIRED_FIELDS` 仅豁免 `schemaVersion`（由版本检查单独
  拒绝），缺失/为 null 的 `digest` 报 `missing-field`；空串/非字符串报 `invalid-field`，摘要不符仍报
  `digest-mismatch`。
- `lib/live/cross-backend-bridge.test.js`：新增“缺少或非法 digest 的任务包默认拒绝且不落账”反例测试，逐字段
  删除全部必填字段断言拒绝，并验证缺 digest 的任务包在 `exchangeEvidence` 与 `recordAttempt` 生产入口均被
  409 拒绝且不落消息/尝试。
- `docs/cross-backend-bridge.md`：必填字段清单补全 `digest`。

验证：`node --test lib/live/cross-backend-bridge.test.js lib/live/cross-backend-bridge-wiring.test.js` 18/18 通过。
