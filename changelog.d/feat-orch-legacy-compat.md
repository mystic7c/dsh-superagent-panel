---
type: feat
title: 旧领域兼容层首片：只读投影、旧 Bot 岗位快照、确定性旧工单动作与旧 HTTP 只读代理
---

背景：A0-A 已能只读预览并显式迁移旧 Engine JSON 快照，但迁移后的旧目标、工单、旧 Bot 与旧 HTTP 调用没有内核侧兼容入口。快照必须保持不可变证据，兼容事实只能写内核 SQLite，且旧工单派发要能以稳定动作 ID 找回原结果，不能在重启或恢复后重复创建。

修改点：schema 升至 5，新增 `kernel_legacy_roles`（旧 Bot → 不可变 `legacy-bot` 岗位快照）与 `kernel_legacy_actions`（确定性旧工单动作台账）；schema 1/2/3/4 须显式 `upgrade: true`，v4→v5 仅补表并保留既有运行与迁移行。新增 `lib/orchestration/legacy-compat.js`：`readLegacyMigratedState` 要求迁移完成并重算快照/清单摘要（回滚后允许只读）；`legacyStateView` 只读投影旧目标、工单、工作流节点、旧 Bot、旧 `roles.json` 岗位/实例与计数；`mapLegacyBotsToRoleSnapshots` 沿用旧 `importLegacyBots` 映射把旧 Bot 规约为 `R-legacy-<hash10>` 岗位内容快照，幂等、冲突/非法定义拒绝且不创建实例；`legacyTicketIdentity`/`dispatchLegacyTicket` 用稳定动作 ID 与确定性 `tkt_<hash16>`，先查动作台账再查快照中同 ID 或 `workflow.key` 工单（命中直接采用），否则先落 `planned` 再通过注入执行器至多执行一次并结算 `completed`/`unknown`，同动作异输入 409，执行异常/未确认与新控制者接管旧 epoch 计划都保持 `unknown` 不盲重试；`reconcileLegacyActions` 按快照对账并报告未决；`legacyRolesView`/`legacyActionsView` 读取内核侧兼容表。`KernelControl` 与 `scripts/kernel-control.mjs` 新增 `legacyState`/`mapLegacyRoles`/`legacyRoles`/`legacyActions`/`legacyTicket`/`reconcileLegacy` 及 CLI `legacy-state`/`map-legacy-roles`/`legacy-roles`/`legacy-actions`/`legacy-ticket`/`reconcile-legacy`。`legacy.js` 的回滚门槛把兼容岗位快照与动作行计为迁移后事实。新增 `lib/orchestration/legacy-http.js` 并在 `index.js` 接入：独立内核目录的旧 HTTP 只读查询（`engine/status|goals|tickets|ticket/:id|roles|instances|bots`）代理到兼容只读入口，非 GET 写调用 409 `KERNEL_COMPAT_READ_ONLY`，未迁移 409 `KERNEL_LEGACY_NOT_MIGRATED`，并发控制 503 `KERNEL_BUSY`，不启动内嵌 Engine 也不创建旧状态文件。

验证：新增 `lib/live/legacy-compat.test.js` 9 项：未迁移/篡改快照拒绝、只读投影与不写源目录、旧 Bot 岗位映射字段/幂等/冲突/非法定义/不创建实例、确定性 ID 与输入校验、先查后发与幂等/冲突、执行器成功/抛错/未确认、快照确定性 ID 与动作键采用、恢复对账、旧 epoch 接管不重发、回滚门槛与回滚后拒绝写、CLI 端到端、旧 HTTP 代理与插件路由代理（只读 200、写 409、锁冲突 503、未迁移 409）、schema v4→v5 升级。Host 2276/2276、发布工具 12/12、渲染 792 项通过（另跳过 1 项 UAT 归属夹具），完整 gates 通过。兼容层仍为第一片：内核内尚无旧状态机推进与旧执行器派发，旧 HTTP 写调用未代理，旧 `roles.json` 岗位/实例未并入新内核表，真实业务后端/产物与服务重启仍未验。
