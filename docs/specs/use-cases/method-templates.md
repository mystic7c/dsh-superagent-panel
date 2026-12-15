# 工作流模板版本升级（S2）

## 背景

依据 `docs/plans/methodology-implementation.md` §7.3：新增版本化工作流模板（`change@4`、`validation-only@2`、`converge@3`、`investigate-change@2`），旧版本保留给已运行目标；节点输入 digest 纳入方法字段；评审采用四维 JSON 与失败路由。

## UC-METHOD-TEMPLATES 工作流模板版本升级

| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |
| --- | --- | --- | --- | --- | --- |
| AC-METHOD-TEMPLATES-01 | 新模板版本 | 解析模板或启动新目标 | `lib/live/workflow.js` 新增 `change@4`（draft-requirements → confirm-contract → design-solution → implement → gates → review → validate-acs → deliver → pr-ready，节点按 §7.3 要求结构化产物）、`validation-only@2`、`converge@3`、`investigate-change@2`；旧版本原样保留；未知版本拒绝；`nodeInputDigestOf` 纳入 `specDigest`/`methodDigest`/风险范围 | 新版本可通过 `templateOf(id, version)` 解析并带稳定 digest；无版本时新目标解析到最新版本且旧目标 pin 版本不受影响；未知版本报错拒绝；输入 digest 随 specDigest/methodDigest/风险变化而变化；新增测试覆盖 | 单测 |
| AC-METHOD-TEMPLATES-02 | 四维评审解析与失败路由 | review-code 节点产出四维评审 JSON，含缺维度、单维 FAIL、缺场景覆盖或业务/环境类失败 | 在 `workflow-run.js` 解析并校验四维评审结论（verdict、dimensions、scenarios、evidenceRefs），任何维度 FAIL 或缺结构不通过；按现有失败分类路由：代码缺陷回实施、业务歧义回需求决策/人工、环境问题等待环境处理；评审绑定候选 | 合法全通过 JSON 通过；缺维度/缺场景/verdict 非 pass 均不通过并进入对应失败路由；候选绑定与旧评审失效规则保持；新增测试覆盖 | 契约 |
| AC-METHOD-TEMPLATES-03 | 回归与文档 | 完成上述改动后 | 补 changelog.d 碎片说明背景/修改点/验证数字；运行完整检查 | 既有模板快照/digest/旧版本行为测试全部通过；新增测试通过；`node --test lib/live/*.test.js`、`node scripts/check-keys.mjs`、`node scripts/gates.mjs` 通过；不升版本、不改 CHANGELOG | 单测 |
