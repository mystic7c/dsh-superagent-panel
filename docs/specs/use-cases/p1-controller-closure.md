# P1 控制器闭环验证：独立复核现场与工作流收口

## UC-P1VERIFY 控制器可观察性排障

| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |
| --- | --- | --- | --- | --- | --- |
| AC-P1VERIFY-001 | 独立复核现场可核对 | 工作流复核节点 | 阅读 docs/quickstart.md 排障一节 | 写明复核 Run 的 validationScene 应指向冻结候选，缺候选停在等待人工 | 人工 |
| AC-P1VERIFY-002 | 收口终点可区分 | 工作流完成 | 阅读 docs/quickstart.md 排障一节 | 写明 completed 后目标显示已完成，PR 可审阅/已合并/已部署分别标注 | 人工 |
