# T06 发布失败归类与重试回归规格

## 背景

本规格保留发布抛错后应如何等待和重试的回归场景，关联 [固定工作流契约](../../reference/workflow-contract.md)。当前 `lib/live/workflow-run.js` 已有 `publish-failed` 的环境失败处理和重试检查，对应测试见 `lib/live/workflow-run.test.js`。本页定义需要保持的行为，实际通过范围按运行证据核对。

## 目标行为

交付节点的发布失败必须被当作「环境/外部状态」失败处理，并且在没有人工动作前不自动重试：
把节点置为 `waiting-external`，`lastError` 写明原因；人工 `workflow.retry` 之后才允许再次发布。

## UC-T06 受控缺陷修复

### AC-T06-01 发布失败归类为环境等待

| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |
| --- | --- | --- | --- | --- | --- |
| AC-T06-01 | 发布失败归类为环境等待 | 程序节点 deliver 调用 publish 抛错 | 运行一次 advanceWorkflow | 节点状态为 waiting-external，lastError.reason 含失败原因；不抛异常到调用方 | 单测 |
| AC-T06-02 | 人工重试前不自动重试发布 | 上述失败后再次 tick 且无人工动作 | 连续运行两次 advanceWorkflow，然后执行 workflow.retry 再 tick | 前两次 publish 只被调用 1 次；retry 后下一次 tick 才再次调用 | 单测 |
