---
type: feat
title: A0-A 旧状态迁移支持显式在飞任务接管与 unknown 占用冻结
---
背景：旧 Engine 状态迁移默认在存在在飞工单、开放预留、运行中唤醒或未结束实例 Run 时以 `KERNEL_MIGRATION_BLOCKED` 阻塞。真实切换需要显式接管路径，把在飞事实冻结为 `unknown` 占用而不是阻塞、重放或释放。

修改点：`preview-legacy` 在保留原阻塞项的同时输出结构化 `handoff`（`legacy-inflight-handoff.v1`，逐项类型/稳定 ID/原状态/快照摘要，并绑定 `sourceRoot` 与快照摘要）。`migrateLegacy`/`migrate-legacy --allow-inflight <file>` 仅在显式授权且提交清单与当前预览逐项一致时迁移；选项非法、清单缺项/多项/篡改/摘要不符或源已变化均拒绝且不写目标；普通无在飞迁移路径与既有错误码不变。接管清单严格校验顶层与项字段（多余/未知字段拒绝，避免成功后 verify 自报损坏），写入 `legacy/manifest.json`、迁移记录 `summary_json` 与 `verify-migration` 校验，同快照重放须同清单才幂等；空接管清单不阻断回滚，仅实际接管项构成回滚门槛。运行副本装配时把接管的工单、预留、唤醒、实例 Run 冻结为 `unknown`（保留原预算/并发份额、不自动派发/释放/伪造成功），工作流节点停 `waiting-external` 并带 `workflow.handoff-unknown`，`advance-legacy` 报告等待且重启幂等；marker 缺失时仅当运行副本仍与冻结种子逐字节一致才重装配，已含核对/结算事实时拒绝丢弃。新增受控 `reconcile-handoff <input.json>` / `KernelControl.reconcileHandoff` 入口：要求 `requestId/itemId/outcome/actor/reason` 等证据，仅核对已冻结的接管项，写不可变核对账本 `handoff-reconciliations.json`，同请求幂等、异内容或重复决定冲突；工单经既有 `legacy-settle` 结算，协调/工作流预留走既有核对并把节点放回 `pending`，唤醒与实例 Run 转终态，全部核对后恢复等待台账；不自动重放、不无证据恢复。存在接管事实时 `rollback-migration` 返回 `KERNEL_ROLLBACK_BLOCKED` 且保留快照；旧控制者仍受控制者排他锁与来源标记隔离。

验证：新增 `lib/live/legacy-inflight-handoff.test.js` 9 项（先红后绿，覆盖严格清单/空清单回滚、marker 保护、reconcile-handoff 四类恢复与冲突幂等、既有结算恢复、CLI 核对）；`node --test lib/live/legacy-inflight-handoff.test.js lib/live/legacy-runtime.test.js` 23/23；完整闸门结果见交付记录。文档补充 `docs/ac-orch-progress.md` 与 `docs/plans/a0/storage-slice.md`；不改客户端、不升版本、不改 `CHANGELOG.md`。
