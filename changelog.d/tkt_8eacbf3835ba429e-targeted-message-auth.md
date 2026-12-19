---
type: fix
title: 定向消息补同协同成员校验与接收者身份强制
---
背景：定向消息评审发现同目标但属于其他协同的实例仍可作为发送方或接收者，且 `message.resolve`/`message.retry` 在缺失 `instanceId` 时默认按接收者处理，发送方可越权推进接收者回执为 resolved；面板解决定向消息时也未携带身份。本改动收紧同协同成员边界与接收者身份校验，不改变既有观察/提问/回答/冲突/解决与建议流程。

修改点：`lib/live/engine.js` 在 `addCollaborationMessage` 对 `fromInstanceId` 与 `toInstanceId` 增加 `scope.collaborationId === collabId` 校验，跨协同（含同目标不同协同）拒绝并记录脱敏拒绝事件，错误码 `coordination.message-member-outside-collaboration`；`_deliverTargetedMessage` 增加 `collaboration-mismatch` 失败原因，实例被改绑到其他协同后重试投递失败且保持可重试；`retryCollaborationMessage` 要求显式 `instanceId` 且等于接收实例，不再回退默认接收者。`lib/live/coordination.js` 的 `resolveMessage` 对定向消息要求显式 `instanceId` 且等于 `toInstanceId`，缺失或发送方/第三方身份均抛 `coordination.message-reader-mismatch` 且不改变状态。`client/src/coordination.js` 的 `resolveMessage` 解决定向消息时携带 `toInstanceId` 作为 `instanceId`；`client/src/i18n.js` 补 `coordination.message-member-outside-collaboration` 中英文 reason 文案；重建 `client/index.js`，不升版本、不改 `CHANGELOG.md`。

验证：`node --test --test-name-pattern "AC-TARGETED-MESSAGE" lib/live/coordination.test.js` 红测 2/2 失败（同目标跨协同实例被接受、缺失身份 retry/resolve 被接受）后转绿 2/2；`node scripts/render-check.mjs` 红测 1/809 失败（定向解决未携带 instanceId）后转绿；新增断言覆盖跨协同发送/接收/双向拒绝与脱敏留痕、缺失身份与发送方越权解决不改变状态、缺失身份补投拒绝、改绑跨协同补投失败 `collaboration-mismatch` 并恢复后可重试、面板解决定向消息携带接收实例身份。
