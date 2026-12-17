# 使用问题修复：状态映射、计数口径与成员归属（问题 02、08、10、11、12、14）

## 背景

依据使用问题记录：workflow-held 被显示为状态未知（08）并导致队列顶部与分组计数不一致（10）；执行中与完成卡片视觉区分不足（02）；成员泳道 Bot 归属丢失全部落入未分配（11）；已完成目标仍显示第 1 / 8 轮（12）、下一步仍有未判定条件且自主推进中矛盾（14）。先查证当前代码仍复现，再修复并补测试。

## UC-FIX-STATE 状态映射、队列计数、成员归属与完成态口径

| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |
| --- | --- | --- | --- | --- | --- |
| AC-FIX-STATE-01 | workflow-held 正式映射与交接文案 | 工单状态为 workflow-held，详情与列表展示；或工单 closed 但节点失败 | 在 ticketState 与 TICKET_VIEW 补 workflow-held 正式标签与视图，后端 STAGE_OF_STATUS 显式同组；工作流节点 succeeded 的 closed 归成功样式，失败关闭不标绿；workspace 交接对 workflow-held 使用专用文案「闸门已通过，等待独立复核与交付许可」 | 徽标不再显示「状态未知（workflow-held）」；前后端状态到分组映射一致；交接待办文案不再误写额度冻结；枚举后端可写状态断言前端均有标签与视图、未映射兜底一致并有测试 | 单测 |
| AC-FIX-STATE-02 | 状态视觉区分 | 同一泳道同时存在执行中与已完成卡片，浅色与深色主题及 reduced-motion | 建立独立状态语义 token（running、success、error、waiting，不直接复用品牌主色）；卡片级区分（左边框、浅色底、图标或徽标）与列头区分；运行动效使用 spinner/pulse，reduced-motion 下保留静态图标、颜色与文字 | 不读文字也能通过颜色、图标形状与卡片样式区分执行中与已完成；closed、failed、stopped 不都归同一中性色；明暗主题对比度可读；render-check 或测试覆盖 tone 与图标断言 | 单测 |
| AC-FIX-STATE-03 | 队列计数单一口径 | 同时存在 working、workflow-held、queued 等状态工单 | 执行队列顶部摘要、筛选标签与下方分组计数改为同一数据源与同一状态到分组映射；未知状态前后端兜底分组一致并输出可观测提示；明确全量与筛选口径 | 含 workflow-held 时顶部与下方分组数字一致；切换筛选或轮询更新不出现同屏矛盾数字；测试断言 status.load 与 tickets counts/列表分组一致，未知状态兜底一致 | 契约 |
| AC-FIX-STATE-04 | 工单 Bot 归属统一 | 工单的 run.bot 只存在 operations 台账而 state.runs 无 bot；已完成目标与进行中目标 | goalsView、队列行、目标工单投影使用与 ticketView 相同的 run 来源（operations 台账最新带 bot.id 的 run）解析 bot；终态工单也保留 bot 归属；成员泳道统计含全部参与工单；协作链区分当前持有与历史参与（已完成 N 单）；workflow-held 纳入当前持有 | 泳道成员条数之和等于目标工单总数，未分配不再吞掉有 run 归属的工单；详情与泳道 Bot 一致；已完成目标仍能展示参与者历史参与；fixture 覆盖 bot 仅在 operations 的场景 | 契约 |
| AC-FIX-STATE-05 | 完成态轮次、下一步与自主推进 | 已完成目标且持久化 doneWhen 仍为 waiting、autonomy.enabled 为 true | done 目标协作链显示「第 N 轮完成」而非「第 N / M 轮」；nextAction 与中英文 twin 复用已解析的完成条件，全部达成时输出完成总结而非 done-unmet，真正未判定时列出条件名称；done 时 AutonomyStrip 隐藏或显示已结束文案；收紧 DoneSheet 留白并合并重复信息 | 已完成目标不再出现「还有 N 条完成条件没有判定」与「自主推进中」；进行中目标仍显示轮次与上限；中英文文案与渲染断言通过 | 单测 |
| AC-FIX-STATE-06 | 回归与文档 | 完成上述改动后 | 补 changelog.d 碎片说明背景、修改点与验证数字；重建 client/index.js；运行完整检查 | 既有 goals/engine/render 测试通过；新增测试通过；`node --test lib/live/*.test.js`、`node scripts/check-keys.mjs`、`node scripts/build-client.mjs --check`、`node scripts/render-check.mjs`、`node scripts/gates.mjs` 通过；不升版本、不改 CHANGELOG | 单测 |
