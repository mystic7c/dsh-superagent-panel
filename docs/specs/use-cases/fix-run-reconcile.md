# 未确认 worker 退出的人工核对与结算入口

## 背景

工作流尝试的 worker Run 退出未确认（`exitConfirmed=false` 或 interrupted/unknown/lost）时，预算预留保持 `unknown` 继续占用名额，节点停在 `waiting-external`（`run-interrupted`），后继不推进也不自动重放；当前只能等待可信的迟到 Run 确认自动恢复（`settleAttemptInState` 的 `unknown`→`consumed`），没有操作者显式核对并人工结算/释放的入口。程序槽位（`workflow.reconcile-program`）已有同模式的人工核对决定，worker 运行预留还缺对应入口。本规格要求补齐服务端约束、目标动作/记录、投影与面板弹窗，并保留原 `unknown` 事实。

## UC-RUN-RECONCILE 未确认 worker 退出的人工核对

| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |
| --- | --- | --- | --- | --- | --- |
| AC-RUN-RECONCILE-01 | 未知运行预留可人工核对并结算 | 工作流尝试的 worker 预留因退出未确认保持 `unknown`，节点停在 `waiting-external`（`run-interrupted`） | 新增共享纯约束（如 `reconcileAttemptInState` / `WorkflowStore.reconcileAttempt`）：仅允许对 `unknown` 的 worker 尝试预留（非 `program` 槽位）核对为 `consumed`（确认该运行已发生/已退出）或 `released`（确认未发生），必填依据与操作者；写入不可变 `runReconciliation`（决定引用、结论、原因、操作者、时间、预留/运行快照）；同一决定引用幂等返回既有事实，另一决定拒绝；`reserved` 须正常结算、非 `unknown` 拒绝、过期快照拒绝 | `consumed` 保持并结算既有用量计数（缺失用量仍标记未知，不伪造零）；`released` 归还 `agentRuns` 名额与 token 占用并清除用量标记；停在 `run-interrupted` 的节点回到 `pending` 由下一拍重新核对事实（核对本身不直接判成功或推进后继），台账 `waiting` 回 `active`；同一运行核对为 `consumed` 后不得再被自动重放；台账保留原 `unknown` 历史与核对引用；重复推进/重启保持幂等。单测覆盖正常、异常、重启、幂等 | 单测 |
| AC-RUN-RECONCILE-02 | 动作、不可变决定记录与投影 | 操作者从面板或 HTTP 核对未知运行预留 | 新增目标动作 `workflow.reconcile-run`（`slotId`、`outcome` 为 `consumed` 或 `released`、`reason`、`expectedRevision`、`expectedTarget`、`requestId`）；操作者由服务端注入（忽略请求体 `actor`）；写入不可变决定记录（如 `run-slot-reconcile`）与索引 | 校验必填原因/结论、`requestId` 幂等与冲突、目标与台账状态、槽位状态与修订/目标快照守卫；非工作流目标、其他目标/节点的槽位、非 `unknown` 槽位拒绝；目标投影列出 `unknown` worker 运行预留（预留 id、节点、工单、Run、原因与快照）供面板展示。单测覆盖成功、幂等、冲突、过期与越权拒绝 | 契约 |
| AC-RUN-RECONCILE-03 | 面板核对入口 | 目标工作区存在退出未确认的未知 worker 预留 | 面板列出未知运行预留并提供「核对运行槽位」弹窗（结论选择、必填依据、失败保留输入与同一 `requestId` 重试、回执展示）；补中英文词条与 render-check 断言 | 面板可完成核对并回读新状态；失败不丢输入且不重复提交；中英文案齐全；既有未知程序槽位核对入口不回退 | 单测 |
| AC-RUN-RECONCILE-04 | 回归与文档 | 完成上述改动后 | 补 changelog.d 碎片说明背景、修改点与验证数字；重建 client/index.js（如涉及）；运行完整检查 | 新增与既有 `node --test lib/live/*.test.js`、`node scripts/check-keys.mjs`、`node scripts/build-client.mjs --check`、`node scripts/render-check.mjs`、`node scripts/gates.mjs` 通过；不升版本、不改 CHANGELOG | 单测 |
