---
type: feat
title: A0-A 旧状态迁移支持显式在飞任务接管与 unknown 占用冻结
---
背景：旧 Engine 状态迁移默认在存在在飞工单、开放预留、运行中唤醒或未结束实例 Run 时以 `KERNEL_MIGRATION_BLOCKED` 阻塞。真实切换需要显式接管路径，把在飞事实冻结为 `unknown` 占用而不是阻塞、重放或释放。

修改点：`preview-legacy` 在保留原阻塞项的同时输出结构化 `handoff`（`legacy-inflight-handoff.v1`，逐项类型/稳定 ID/原状态/快照摘要，并绑定 `sourceRoot` 与快照摘要）。`migrateLegacy`/`migrate-legacy --allow-inflight <file>` 仅在显式授权且提交清单与当前预览逐项一致时迁移；选项非法、清单缺项/多项/篡改/摘要不符或源已变化均拒绝且不写目标；普通无在飞迁移路径与既有错误码不变。接管清单写入 `legacy/manifest.json`、迁移记录 `summary_json` 与 `verify-migration` 校验，同快照重放须同清单才幂等。运行副本装配时把接管的工单、预留、唤醒、实例 Run 冻结为 `unknown`（保留原预算/并发份额、不自动派发/释放/伪造成功），工作流节点停 `waiting-external` 并带 `workflow.handoff-unknown`，`advance-legacy` 报告等待且重启幂等；既有 `legacy-settle`/unknown 核对路径可恢复。存在接管事实时 `rollback-migration` 返回 `KERNEL_ROLLBACK_BLOCKED` 且保留快照；旧控制者仍受控制者排他锁与来源标记隔离。

验证：新增 `lib/live/legacy-inflight-handoff.test.js` 4 项（先红后绿）；`node --test lib/live/legacy-migration.test.js lib/live/legacy-runtime.test.js` 39/39；完整闸门结果见交付记录。文档补充 `docs/ac-orch-progress.md`；不改客户端、不升版本、不改 `CHANGELOG.md`。
