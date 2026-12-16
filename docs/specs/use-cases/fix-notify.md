# 使用问题修复：通知群路由与群消息版式（问题 04、05）

## 背景

依据使用问题记录（问题 04 来源群消息缺少目标/工单内容且排版混杂；问题 05 ml-ebs 目标的消息发到 SuperAgent 群）。先按当前代码查证两问题仍可复现，再修复并补测试；修复不得破坏既有直接群消息触发与旧目标行为。

## UC-FIX-NOTIFY 通知群路由隔离与群消息模板

| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |
| --- | --- | --- | --- | --- | --- |
| AC-FIX-NOTIFY-01 | 目标派生工单携带权威来源群 | 目标有来源群 goal.chatId 且派发起草工单或工作流节点工单；或目标无 chatId | 目标派生建单（engine 的 spec.draft 与 workflow-run 的节点建单）显式传入 goal.chatId；injectTicket 在 goalId 存在时解析目标 chatId，不再回退 watchChatIds[0]；无来源群目标留空并在面板提示未绑定通知群 | 有来源群目标的所有派生工单 origin.channelId 等于 goal.chatId；无来源群目标不会落到第一个监听群（channelId 为空）；直接由群消息触发的工单路由保持原样；新增多群（第一群为 SuperAgent）与 ml-ebs 场景单测通过 | 契约 |
| AC-FIX-NOTIFY-02 | 发送前归属校验与存量迁移 | 存量工单 origin.channelId 与 goal.chatId 不一致，或 notify.json 有 pending 待发通知 | 通知派生与所有直接发送入口（报告回复、目标消息）使用统一的目标允许通知群解析：有 goalId 时以 goal.chatId 为权威并校验 repoId 与 chatRepos 对应关系，不一致则拒绝发送并记录可观测原因/面板待办；提供幂等迁移修正未完成目标关联工单与 pending 通知（已发送历史不改、迁移前备份） | 错误路由的工单通知只发目标来源群；不一致被拒发并可在面板看到原因；迁移幂等、仅修未完成与 pending、不修改已发送历史；测试覆盖多群与缺失 goal.chatId 场景 | 契约 |
| AC-FIX-NOTIFY-03 | 群通知数据补全与统一模板 | 触发已接单、失败、闸门、合并等群通知 | 通知事件补充目标正文摘要、工单/节点摘要与中文章节阶段名；统一渲染器输出标题加两列字段表（目标、工单、仓库、下一步等）加回复操作提示，并保留纯文本降级；字段有长度上限、脱敏且不含 token、绝对路径、diff | 已接单消息包含目标编号与目标内容摘要、工单号与节点中文名/任务摘要、仓库、下一步；各类型字段固定且空字段不渲染空行；超长截断与脱敏有单测；renderNotification 单测覆盖中文与英文 | 单测 |
| AC-FIX-NOTIFY-04 | 报告类消息摘要化 | 节点报告完成后的群消息与来源回复 | 报告类消息不再直接透传 worker.text 前 1200 字；改为结论摘要（结论、阻塞项、改动范围、验证结果、面板或工件链接）；完整报告保留在面板与工件中；与通知共用统一渲染器 | 群消息为摘要表加链接且有长度上限；不再出现大段原始 Markdown；完整报告仍可查；单测覆盖摘要生成、链接与截断 | 单测 |
| AC-FIX-NOTIFY-05 | 回归与文档 | 完成上述改动后 | 补 changelog.d 碎片说明背景、修改点与验证数字；运行完整检查 | 既有 notify/executor/engine 测试通过；新增测试通过；`node --test lib/live/*.test.js`、`node scripts/check-keys.mjs`、`node scripts/build-client.mjs --check`、`node scripts/render-check.mjs`、`node scripts/gates.mjs` 通过；不升版本、不改 CHANGELOG | 单测 |
