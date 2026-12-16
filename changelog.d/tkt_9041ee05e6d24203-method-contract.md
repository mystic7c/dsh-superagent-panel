---
type: feat
title: 契约冻结方法字段与目标方法预检（UC-METHOD-CONTRACT）
---
背景：方法配置（methodProfile/methodDigest/风险）与 AC 场景类型（H/E/INV）需要进入目标契约与节点输入摘要，避免方法或风险变化后旧验证结果被静默沿用；开启目标前也需要按方法模式诊断 spec-v1 规格完整性与高风险自主推进（docs/plans/methodology-implementation.md §5.4/§7.1，S1）。

修改点：
- `lib/live/verification.js`：`buildContract` 产出 `methodProfile`/`methodDigest`/`risk`，AC 增加由编号后缀派生的 `kind`（旧 AC 不新增字段），`acDigest` 输入与结果不变。
- `lib/live/specs.js`、`lib/live/goals.js`、`lib/live/workflow.js`、`lib/live/workflow-run.js`：spec-v1 探测记录暴露 SPEC `risk/status/version/path`；契约写入方法字段与作用域最高风险，确认目标/范围时同步刷新；`methodDigest` 进入 `nodeInputDigestOf` 与派发工单输入摘要（缺省不改变旧摘要）。
- `lib/live/engine.js`：`autonomyPreflight` 增加方法检查项（`method-spec`、`method-risk`）；`goalDraft` 返回方法、SPEC 列表、场景（含 kind）、风险、适用检查与未决/缺口项；`openGoal` 在 enforce 且 spec-v1 非完整时拒绝 workflow 目标并诊断缺失项，shadow 仅告警，legacy ac-table 不新增拦截；H 风险 + 自主推进默认要求 `allowHighRisk`。
- `client/src/cockpit.js`、`client/src/i18n.js`、`client/index.js`：确认卡展示方法/风险/SPEC/场景/适用检查/未决项，enforce 阻断禁用启动并给出说明，shadow 告警提示。
- `lib/live/method-contract.test.js`、`scripts/render-check.mjs`：补充契约、摘要、预检与确认卡渲染断言。

验证：`node --test lib/store.test.js lib/live/*.test.js` 2045/2045；`node scripts/render-check.mjs` 通过（SKIPPED 1 既有跳过）；`node scripts/check-keys.mjs` 通过；`npm run types`、`npm run check:js` 通过；`node --check index.js`、`node scripts/build-client.mjs --check` 通过。
