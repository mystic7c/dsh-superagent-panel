# Method 提示段与节点结构化产物（S2）

## 背景

依据 `docs/plans/methodology-implementation.md` §7.2：把方法协议作为系统级提示段注入 worker 任务包，并要求工作流节点输出结构化 JSON 产物，缺失必需结构时节点不判成功。

## UC-METHOD-PROMPTS Method 提示段与结构化产物

| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |
| --- | --- | --- | --- | --- | --- |
| AC-METHOD-PROMPTS-01 | method 提示段与注入 | 组装 worker brief 或工作流节点 brief | `lib/live/prompts.js` 新增 method 段（`PROMPT_ORDERS.method=130`，位于 brief 100 与 conventions 140 之间；`PROMPT_SECTION_NAMES.method='superagent:worker:method'`；声明优先级：系统硬边界 > Method Pack > 仓库 AGENTS/workerInstructions > Bot notes/目标纠偏）；`executor.js` 的 `workerBrief` 注入 Method Pack 摘要：profile 版本、本范围 SPEC 文件与章节、场景 ID 列表、分层/依赖规则、测试约定、Red/Green 上报要求、风险等级适用检查 | 段落顺序与名称常量正确且新增单测断言；workerBrief 包含 Method Pack 摘要与本范围 SPEC 切片（不复制整套规范）；无方法配置时 brief 行为兼容；新增测试覆盖 | 单测 |
| AC-METHOD-PROMPTS-02 | 节点结构化产物与校验 | 不同 taskRole 节点（draft-requirements、design-solution、implement、review-code、investigate、re-test）运行并输出报告 | 扩展 `workflow-run.js` 的 `workflowBrief` 角色要求：draft-requirements/design-solution 覆盖 UXD、DDD、受影响 Host/Client 层与文件、风险等级、逐场景验证计划、未决问题；implement 输出变更说明+触及场景 ID+Red 证据引用+测试/检查命令与结果；review-code 输出四维评审 JSON（verdict pass/fail，dimensions 含 architecture/contract/ux/dataEffects 各含 verdict 与 findings，另有 scenarios 与 evidenceRefs）；investigate/re-test 增加受影响场景 ID 与证据引用；`roleReportProblemDetail`/`reviewVerdictOf` 校验结构完整性 | 缺必需章节/维度/场景覆盖或伪造 JSON 的产物不判节点成功并按现有失败路由处理；完整合法产物通过并被解析；review 绑定候选；旧模板版本 pin 的行为不受影响；新增测试覆盖 | 单测 |
| AC-METHOD-PROMPTS-03 | 回归与文档 | 完成上述改动后 | 补 changelog.d 碎片说明背景/修改点/验证数字；运行完整检查 | 既有 prompts/executor/workflow-run 测试全部通过；新增测试通过；`node --test lib/live/*.test.js`、`node scripts/check-keys.mjs`、`node scripts/gates.mjs` 通过；不升版本、不改 CHANGELOG | 单测 |
