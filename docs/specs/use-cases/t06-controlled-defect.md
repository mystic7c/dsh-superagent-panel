# T06 受控真实缺陷：deliver 节点发布失败的处理

## 背景

`lib/live/workflow-run.js` 的 `advanceWorkflow` 在程序节点 `deliver` 上调用 `publish`（`publishHeld`）。
当前没有捕获 `publish` 抛出的错误：异常冒泡到 `goals.tick` 的 try/catch 只写一行日志，节点状态与失败分类都不落账。
结果是失败不可见、下一次 tick 又会重新派发同一动作，也无法让人工按失败类别处理（违反设计 §8 的失败路由）。

## 目标行为

交付节点的发布失败必须被当作「环境/外部状态」失败处理，并且在没有人工动作前不自动重试：
把节点置为 `waiting-external`，`lastError` 写明原因；人工 `workflow.retry` 之后才允许再次发布。

## UC-T06 受控缺陷修复

### AC-T06-01 发布失败归类为环境等待

| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |
| --- | --- | --- | --- | --- | --- |
| AC-T06-01 | 发布失败归类为环境等待 | 程序节点 deliver 调用 publish 抛错 | 运行一次 advanceWorkflow | 节点状态为 waiting-external，lastError.reason 含失败原因；不抛异常到调用方 | 单测 |
| AC-T06-02 | 人工重试前不自动重试发布 | 上述失败后再次 tick 且无人工动作 | 连续运行两次 advanceWorkflow，然后执行 workflow.retry 再 tick | 前两次 publish 只被调用 1 次；retry 后下一次 tick 才再次调用 | 单测 |
