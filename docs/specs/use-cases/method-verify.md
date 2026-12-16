# 验证台账收紧与自主推进边界（S3）

## 背景

依据 `docs/plans/methodology-implementation.md` §7.6：收紧 `validateVerification` 与 `autoVerifyAcs`，使证据类型、场景、引用形态、环境绑定与风险边界按方法协议强制；`evaluateAcs` 口径不变。

## UC-METHOD-VERIFY 验证台账收紧与自主边界

| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |
| --- | --- | --- | --- | --- | --- |
| AC-METHOD-VERIFY-01 | validateVerification 收紧 | 提交验证记录：场景不存在、单测/契约缺可定位引用、UAT 无环境/部署绑定、人工记录由非 human 冒充、携带 traceRef | 收紧 `lib/live/verification.js` 的 `validateVerification`：契约场景必须存在且 `kind` 来自契约；`单测`/`契约` 的 `evidenceRefs` 必须包含可定位测试/断言引用、闸门 acResults 工件或 trace 命中（不能仅一段文字）；通过记录仍必须带 evidenceRefs；`UAT` 必须带部署/环境绑定；`人工` 只接受 `verifier.kind==='human'`；新增可选 `traceRef` 校验；`evaluateAcs` 的 passed/failed/blocked/not-run/conflict/unverified 与失效规则保持不变 | 各反例被拒绝并给出字段错误，不污染已有记录；合法记录通过；旧记录格式兼容（缺字段按规则判定）；`evaluateAcs` 既有测试不变；新增反例测试覆盖 | 单测 |
| AC-METHOD-VERIFY-02 | autoVerifyAcs 收紧 | 目标开启自主推进且复核/闸门/场景/H 风险/UAT 证据条件不同组合 | 收紧 `autoVerifyAcs` 前置条件：四维评审 JSON 全维度通过、`builtin:trace` 通过、目标绑定同一候选与 `specDigest`；仅允许 `单测`/`契约` 自动通过；`人工` 永不自动；`UAT` 仅当 `autonomy.allowUatAutoVerify` 且有真实部署/full-verify 证据才可（默认关闭）；H 风险默认不自动通过（`autonomy.allowHighRisk=false`）；不确定/缺数据保持等待、不兜底通过 | 四维未全过/trace 未过/候选或 specDigest 不一致时不写自动记录；人工 AC 永不自动生成通过；UAT/H 风险按配置边界阻断；满足条件的非人工 AC 记录 verifier kind 与证据工件正确；新增测试覆盖 | 单测 |
| AC-METHOD-VERIFY-03 | 回归与文档 | 完成上述改动后 | 补 changelog.d 碎片说明背景/修改点/验证数字；运行完整检查 | 既有 verification/gate-evidence/workflow-run 测试全部通过；新增反例测试通过；`node --test lib/live/*.test.js`、`node scripts/check-keys.mjs`、`node scripts/gates.mjs` 通过；不升版本、不改 CHANGELOG | 单测 |
