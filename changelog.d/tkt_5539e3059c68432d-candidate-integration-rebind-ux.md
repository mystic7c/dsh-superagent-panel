---
type: fix
title: 整合候选基线改绑失效守卫与失败详情可访问性
---
背景：独立复核发现契约基线改绑后旧整合候选仍可在投影中显示为当前通过，且复验、子候选校验、交付绑定缺少与当前 `contract.target` 的一致性核对；整合候选失败详情也缺少 `aria-live` 状态播报与带 `aria-expanded` 的可展开原生按钮。

修改点：
- `lib/live/goals.js`：新增整合基线规范化与一致性校验助手；`confirmWorkflowTarget` 在基线改绑时标记旧整合候选为 `stale`；`integrationViewOf` 将基线或子候选 `baseSha` 不匹配当前契约的候选投影为已过期；`_integrationChildCheck` 校验 `child.baseSha` 且排除整合自身验证记录；`createIntegrationCandidate` 拒绝基线不一致的子候选；`verifyIntegrationCandidate` 在复验前（含幂等重放）与复验收尾核对当前基线与已批准契约，变化后写入失败检查、原因与证据；`integrationDeliveryHold` 在放行前核对候选/子候选基线与 `contract.target`，漂移一律返回 `engine.delivery-integration-drift`。
- `lib/live/engine.js`：`bindIntegrationDelivery` 在改动交付工作树前校验候选与子候选基线仍匹配当前已批准契约，旧基线候选直接拒绝。
- `client/src/cockpit.js`：整合候选状态区使用 `role="status"`/`aria-live="polite"` 播报；过期状态中英双语展示并禁用复验；失败详情默认收起，由带 `aria-expanded`/`aria-controls` 的原生按钮展开/折叠失败检查与证据，交付阻止说明保持 `role="alert"`；重建 `client/index.js`。
- 测试与文档：`lib/live/candidate-integration.test.js` 增加基线改绑与复验期间改绑的失败测试；`scripts/render-check.mjs` 增加 `aria-live`、失败详情展开/收起的可访问性断言；更新 `docs/pages.md`。

验证：
- `node --test lib/live/candidate-integration.test.js`：14/14 通过
- `node scripts/build-client.mjs --check`、`node scripts/check-keys.mjs`、`node scripts/render-check.mjs`：通过（render-check 920 项）
