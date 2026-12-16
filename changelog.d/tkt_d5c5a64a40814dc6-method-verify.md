---
type: feat
title: 验证台账收紧与自主推进边界（UC-METHOD-VERIFY / S3）
---
背景：方法论文档 §7.6（S3）要求验证记录必须可定位、可绑定，并收紧自主推进自动写入 AC 验证记录的前置条件，避免纯文字说明、未部署的 UAT 或不合格评审被当成程序/人工通过证据。

修改点：
- `lib/live/verification.js`：契约场景 kind 由契约显式值或 AC 编号后缀在服务端派生，拒绝记录自报或与契约不符；单测/契约通过记录必须包含可定位测试/断言引用、闸门 acResults 工件（名称身份或摘要+字节数）或 trace 命中，纯说明文字拒绝；UAT 通过记录必须携带真实部署/环境绑定并校验 environment/commit/deploymentKey 与契约一致；人工 AC 只接受 human；新增可选 `traceRef` 校验与持久化；`normalizeVerification` 落盘 acKind/traceRef/部署绑定字段，`validateVerification`/`importVerifications` 支持 `{deployment, trace}` 且保持整批原子拒绝；`evaluateAcs` 口径不变。
- `lib/live/gate-evidence.js`：UAT 闸门通过只有在部署绑定与候选/环境匹配时才落账并写入部署绑定字段，部署前留给 full-verify。
- `lib/live/workflow-run.js`：`autoVerifyAcs` 收紧为四维评审严格通过、候选/specDigest/契约修订一致、最近 gates run 完整 `method:trace` builtin 通过（从 operations 读取完整 run.gates，摘要回退保持等待）、仅单测/契约自动通过；人工永不自动；UAT 默认关闭，开启 `allowUatAutoVerify` 仍要求已部署工单与真实部署绑定 + full-verify 工件；H 风险默认不自动通过，开启 `allowHighRisk` 仍要求 gate acResults 或 full-verify 工件与 trace 命中；缺数据保持等待。自动记录经收紧后的 validateVerification 校验，落盘 autonomy 工件与可定位证据引用。
- `lib/live/verification.test.js`、`lib/live/autonomy.test.js`、`lib/live/goals.test.js`、`lib/live/api.test.js`：新增 UC-METHOD-VERIFY-01/02 正反例与真实摘要路径回归测试，更新既有 fixture 使其满足可定位引用与 UAT 部署绑定规则。

验证：`node --test lib/live/*.test.js`（2090 项全部通过）；`node --check index.js`、`node scripts/build-client.mjs --check`、`node scripts/check-keys.mjs`、`npm run check:js`、`node scripts/render-check.mjs`。
