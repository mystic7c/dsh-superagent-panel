# 工作流岗位派单

在仓库编辑页设置 workflow.execution。保留 null 时沿用旧的节点派单方式。迁移前先检查旧 Bot 的职责、备注、模型、技能、工具限制和仓库适用范围。运行中的目标应当先结束，已派出的工单沿用原绑定。

```json
{
  "profiles": {
    "default": {"backend":"dsh"},
    "audit": {"backend":"dsh"}
  },
  "bindings": {"review-code":"audit"},
  "resources": {"knowledge":["development"],"credentials":["0001911","admin"]}
}
```

profiles 每项可指定 preset 和 model 对象，后者支持 provider、model、reasoningEffort。bindings 按 taskRole 指定执行配置。岗位仍由 nodeRoles、stageRoles 和内置映射确定。只要指定了执行配置，旧节点 Bot 映射即不参与该流程。显式旧 Bot 指派需先处理冲突。普通手工工单保留旧路径。

知识文件由本地管理员维护，放在插件状态目录的 project-knowledge/仓库编号/引用名.md，单份上限 16 KiB。只写允许各岗位阅读的项目背景。ml-ebs 凭据按账号存于当前用户 ~/.dsh/superagent-resources/ml-ebs/ 下，目录 0700，文件名为账号，文件 0600，内容只包含口令且无换行。该方式依赖当前操作系统用户隔离。不要把口令写入配置、日志或者工单。项目登录工具仅对正在执行且通过服务归属校验的本地验收开放，子进程通过 EBS_UAT_TOKEN 使用临时登录，结束后退出登录。

通过 GET engine/repo/仓库编号/execution-preview 检查配置，不创建工单或实例。ml-ebs 按 change@5 检查。若工作流已完成且全部协同任务一一对应已验证的工作流工单，archive.completed 可关闭该协同并退出闲置实例。这个操作保留结论签收记录。独立父节点协同仍需验收和交接。

## 按节点申请协助

仓库编辑页填写默认执行配置后显示协助等级。未设置 assistance 的仓库沿用原协同开关。显式 off 走标准工作流，specialist 允许 L1，on-demand 允许 L1 和 L2。L2 还要求 workflow.coordination.enabled 为 true。以下是 workflow.execution 示例。

```json
{
  "profiles": {"default": {"backend": "claude"}},
  "bindings": {},
  "assistance": {
    "mode": "on-demand",
    "approval": "manual",
    "timeoutMinutes": 60,
    "roles": ["role-builtin-investigator", "role-builtin-reviewer"]
  }
}
```

- 需求、设计、实施、调查节点在未改动文件时判断是否遇到能力缺口。通过 request_assistance 给出问题、尝试记录、所需岗位和预期证据。Host 校验自主执行授权、只读能力和岗位范围。环境缺失、资源不足按原流程处理。
- L1 为单一问题增加一个只读调查节点。L2 在多个独立问题或证据冲突时建立局部计划，协调者只分工和汇总。调查交付后由独立复核岗引用对应工单给出结论。局部结论不替代目标验收。
- manual 要求逐次采纳计划和确认结论。policy 受仓库 workflow.coordination.policy 和目标授权共同约束。autoStart、autoRun、autoWake、autoDispatch、autoAdopt、autoAcceptConclusion 分别控制发起、运行、唤醒、派单、采纳、接受。未授予的自动操作仍需人工处理。
- 协助和恢复执行均按新工单计费。恢复时沿用父节点和实例，核对候选与授权。相同申请不重复派单，超时或授权收紧转人工处理。专项成员不可继续委派。停用新模式前先处理进行中的协助。
