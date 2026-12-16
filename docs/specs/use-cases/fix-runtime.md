# 运行时健壮性修复：结构化 JSON 解析与中断运行恢复

## 背景

夜间自开发过程记录的系统问题：design 报告因缩进围栏或围栏标签追加文字被误判缺少结构化 JSON（曾需目标纠偏加工作流重试）；插件重载后 interrupted run 因 canResume=false 且无核对放行入口，手动重跑被 /ticket/:id/run 返回 202 掩盖拒绝，工作流节点停在 dispatching 需要改派绕过。先查证当前代码仍复现，再修复并补测试。

## UC-FIX-RUNTIME 结构化输出解析与中断恢复修复

| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |
| --- | --- | --- | --- | --- | --- |
| AC-FIX-RUNTIME-01 | 结构化 JSON 围栏解析健壮性 | 报告正文含缩进围栏、围栏标签追加说明文字（如 json Design Contract）、正文存在较早示例 JSON 块后再出现正确 JSON 块，或只有损坏 JSON | 统一严格且有容错的围栏提取：允许行首缩进、info string 以 json 开头并容忍后续附加文字（大小写不敏感），闭合围栏允许前导空白；按文档顺序取最后一个可解析为对象的代码块，忽略不可解析的前置示例块；design、investigate 与复核 verdict 解析共用实现 | 缩进围栏与附加标签的合法 JSON 块被正确解析；前置示例块不再吞掉主块；真正缺失或全部损坏时仍如实报缺少结构化 JSON；新增正反例单测通过 | 单测 |
| AC-FIX-RUNTIME-02 | interrupted run 的核对放行与拒绝语义 | 插件重载或宿主重启后存在 interrupted run 且 canResume=false，操作者尝试重跑或恢复 | 提供明确的核对并放行动作或 API，使操作者确认后可为该工单启动新运行；/ticket/:id/run 在会因 run_exit_unverified 拒绝时同步返回非 2xx 与可诊断错误，不再先返回 202 后静默失败；审计记录核对者与原因 | 经核对放行后重跑可用；未核对直跑给出明确错误状态与原因；API 不产生假 started；单测覆盖拦截与放行路径 | 契约 |
| AC-FIX-RUNTIME-03 | 工作流节点中断后可恢复 | 工作流节点处于 dispatching 而关联工单回到 ready 且 run 为 interrupted | 节点控制器识别该状态进入可恢复等待并按明确路径提供重试或重开尝试（复用新尝试机制），不再无限显示原工单等待核对或接手；保留原工单与运行供审计 | 中断后节点不会无限停滞，可按设计重开新尝试或等待明确处理动作；旧运行不被改写；新增 workflow-run 测试覆盖 | 单测 |
| AC-FIX-RUNTIME-04 | 回归与文档 | 完成上述改动后 | 补 changelog.d 碎片说明背景、修改点与验证数字；运行完整检查 | 既有 workflow-run/executor/worker-tools 测试通过；新增测试通过；`node --test lib/live/*.test.js`、`node scripts/check-keys.mjs`、`node scripts/gates.mjs` 通过；不升版本、不改 CHANGELOG | 单测 |
