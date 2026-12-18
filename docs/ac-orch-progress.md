# AC-ORCH 开发与验收进度

2026-12-18 以 1.8.5 为基线，叠加 `fix/orch-p0-closure`（基于 origin/develop `a582596`）本地未发布改动，逐条核对[系统需求 §10](system-requirements.md)的原场景、预期和证据要求。分期依据[产品设计 §8–11](product-design.md)、[详细设计](orchestration-detailed-design.md)与[UI 规格](ui-redesign.md)。[剩余开发计划](#剩余开发计划)按风险和依赖排序。

## 当前汇总

本轮变更涉及 AC-028、029、054。首交列保留历史结论。旧基线的真实试点不覆盖本轮变更。

本轮本地验证（Node 24.22.2）通过 Host 2327/2327、发布工具 12/12 和渲染 792 项。夹具没有启用 UAT 的仓库，跳过 1 项结果归属检查。类型、词条、构建、文档与方法检查通过，架构规则未配置。隔离 DSH 加载临时 npm 包，Host API、四个页签通过，Chrome 控制台零错误。额度测试使用模拟 DSH、Codex 和 Claude 回执，未消耗真实额度做耗尽测试，未安装 Desktop。

Token 仅作统计，旧配置中的上限不参与启动判断。未报告用量标为未知，已确认退出可继续推进。退出未知仍占运行名额，须收到同一运行的明确退出确认。迟到的累计用量只补增加部分。

内嵌执行器依据后端错误回执识别 `backend_quota`，按后端暂停自动派发。普通 429、网络错误和回答正文不触发额度等待。仅在开启自动派发且有可信重置时间或同后端手动执行成功后，普通自动工单才可重试。工作流、协同、手动和演练任务不走通用自动重试。独立模型探针返回停机原因，按需手动重试。

实现：已有实现 6；部分实现 49；尚未实现 4。
验证：首交通过 14；自动化已验 34；待真实验收 7；待验 4。

**三个 P0 子任务持续推进：本轮修复三个已复现的协同交接/证据 P0 漏洞，补上迟到结果与程序活动并发池反例（停止或换版后的协调者结果归档不应用、旧计划执行结果按原计划拒绝、工作流外部程序节点占同一池槽位且不占模型预算），补上未知程序槽位人工核对入口与真实子进程强杀反例，并收紧普通只读计划调整的自动采用边界（AC-005 组合验收），并推进 A0-A 旧 Engine JSON 的只读预览、显式快照迁移（schema 4）、校验/回滚门槛与内嵌 Engine 兼容入口守卫，并新增旧领域兼容层（只读投影、旧 Bot → `legacy-bot` 岗位快照、确定性旧工单动作台账与恢复对账、旧 HTTP 只读代理，schema 5；随后装配内核运行副本、默认旧工单执行器、旧工作流状态机推进/结果回写、非工作流旧目标轮次推进与受控旧 HTTP 写代理、程序节点真实执行、`full-verify`/`final-check` 内建执行与更多受控旧写路由），并修复四个已复现越权/绕过问题（独立内核迁移后目标读权限、兼容工作流预算、兼容路径父节点协同交接、程序槽位人工核对 consumed 后重复预留），并修复三个已复现运行时一致性问题（并发调用旧兼容 `advanceLegacy` 重复发布外部动作、预算结算未校验 Run 归属、工单明确失败/未启动/退出未知的预留结算规则不统一），并修复退出未确认 Run 仍判定节点成功并推进后继的 P0 问题（两模式节点成功门禁与 `unknown` 预留迟到确认单次结算），并补旧兼容程序槽位人工核对入口（`workflow.reconcile-program` 受控旧写路由、共享纯约束 `reconcileProgramSlotInState`、不可变决定记录与索引、服务端操作者与幂等/冲突/重启恢复）；此前已补齐协同父节点交接门禁、A0-A 受信配置/预算/产物及停止与执行许可并发池/重启核对/无进展停车。** AC-020 已有必需任务取消授权、父节点交接与证据归属自动化反例，AC-005 已有范围扩大/伪装只读/必需项移除组合反例，AC-028、054 已有跨运行争用、共用并发池、程序活动槽位与未知程序槽位人工核对回归，AC-044 已用独立 Codex CLI 完成中断与恢复，并新增受信配置/预算/产物与旧数据兼容入口回归。真实多人/真实父节点接力、真实 Host 并发停止/重启、旧数据兼容层后续（独立模式授权变更入口、真实服务重启、旧 HTTP 运行/发布/关卡/回答/改派、工作流签收/验证导入/实例/协同/设置等其余写路由、旧岗位实例并入）与业务 UAT 仍有缺口，59 条 AC 的主要状态计数保持不变。

### 本轮 P0 进展

前一轮基线用 Node 24.22.2 验证。Host 2313/2313、发布工具 12/12、渲染 792 项通过。另跳过 1 项 UAT 结果归属检查，夹具没有启用 UAT 的仓库卡片。语法、构建一致性、词条、类型、文档与方法检查通过，架构规则未配置而跳过。本轮新增失败反例并修复：父节点角色以工作流节点权威 `taskRole` 为准，请求 `parent.taskRole` 覆盖或不一致均阻断；协同台账读取异常/损坏必须阻断父节点推进（`workflow.collab-handoff-unreadable`）；必需产物 `deliverables` 必须带 `taskId` 且只能满足该任务的产物，证据须为该任务自有工单或已登记且实际存在非空的产物文件，禁止跨任务复用。本轮续补：执行器结算携带原 `planId`，旧计划迟到结果不能改写新计划同名任务；协调者结果在停止/暂停、目标停止、协同关闭或计划已换版后只归档为说明（`action: late`）并结束唤醒，不提交计划/结论；工作流 `deliver/pr-ready/await-deploy/full-verify` 外部活动预留 `kind:'program'` 槽位，不占 `agentRuns` 预算，接管遗留程序预留转 `unknown` 继续占用，未知槽位阻止自动重放（`workflow.program-reconcile`）。本轮再补未知程序槽位人工核对：`WorkflowStore.reconcileProgramSlot` 仅允许核对 `unknown` 程序槽位（`consumed` 确认已发生 / `released` 确认未发生），写入 `programReconciliation` 并把停在 `program-reconcile` 的节点放回 `pending`；`workflow.reconcile-program` 由服务端注入操作者，写不可变决定记录 `program-slot-reconcile`（原因、操作者、槽位快照），支持 `requestId` 幂等/冲突与目标、台账、槽位状态守卫；真实子进程 SIGKILL 强杀持有程序预留的台账进程后接管转 `unknown` 占池、核对 `released` 后才释放的回归已补；面板验证台账列出未知程序槽位并提供核对弹窗与回执（中英文案）。本轮再补 AC-005 普通只读自动采用边界：`_classifyCoordinationPlan` 把改写既有任务说明、给既有只读任务新增必需产物/必需标记/工作流绑定/岗位版本、移除既有依赖、删除必需任务、新增带必需标记或工作流绑定的只读任务都归为 `protected` 等待人工；补充等待关系与内容不变的只读任务增减仍为 `ordinary`；`checkRequiredRevision` 补删除必需任务、节点/角色绑定与必需产物的直接反例。A0-A 再补旧 Engine JSON 迁移与兼容入口第一片：schema 4 新增 `kernel_migrations`；`preview-legacy` 只读生成已知状态材料的清单与快照摘要，列出计数、来源水位、旧 Bot 历史身份、受影响仓库/群，并把在飞工单/Run/唤醒、`reserved`/`unknown` 预留、未知或摘要不符模板、缺失依赖、阻塞台账、损坏 JSON、未识别条目与符号链接列为阻塞；`migrate-legacy` 在空闲独立目标目录持锁复制快照到 `legacy/state/`、写 `legacy/manifest.json` 并逐文件校验后记录迁移行，同快照重放幂等、异快照冲突、失败保留快照与 `legacy/failure.json`；`verify-migration` 重算清单与文件摘要；`rollback-migration` 仅在无迁移后配置/运行/事件/回执事实时标记 `rolled_back` 并保留快照，之后该目录拒绝新运行/配置；内嵌 `Engine.load()` 对含内核存储的目录拒绝启动（`KERNEL_INDEPENDENT_MODE`）；插件入口把旧 HTTP 只读查询代理到内核兼容入口、写调用 409 拒绝且不启动内嵌 Engine。A0-A 再补旧领域兼容层首片：schema 5 新增 `kernel_legacy_roles` 与 `kernel_legacy_actions`；`legacy-state` 只读投影旧目标/工单/工作流/旧 Bot/旧岗位与实例（要求迁移完成且快照校验通过，回滚后仍可只读）；`map-legacy-roles`/`legacy-roles` 把旧 Bot 映射为不可变 `legacy-bot` 岗位快照（确定性角色 ID、幂等、冲突与非法定义拒绝、不造实例）；`legacy-ticket`/`legacy-actions`/`reconcile-legacy` 使用稳定动作 ID 与确定性工单 ID（先查动作台账与快照中同 ID 或 `workflow.key` 工单、命中直接采用，否则先落 `planned` 至多执行一次），同动作异输入冲突、执行异常/未确认记 `unknown`、新控制者把旧 epoch `planned` 转 `unknown` 且不盲重试、按快照对账；兼容事实阻止回滚，回滚后写命令拒绝；旧 HTTP 兼容代理返回 `compat: legacy-http.v1`，第一片写调用 409 `KERNEL_COMPAT_READ_ONLY`，并发锁 503 `KERNEL_BUSY`，未迁移 409 `KERNEL_LEGACY_NOT_MIGRATED`。A0-A 再补内核内旧状态机推进与旧执行器派发：首次写入兼容操作把验证过的快照一次性装配到私有运行副本 `legacy/runtime/state/`（快照保持不可变并继续通过 `verify-migration`、`legacy-state` 投影副本 `source: runtime`、副本阻止回滚、打开时校验副本目录私有权限）；`legacy-ticket` 默认由内核旧执行器把确定性工单写入工作副本（旧工单字段形状、`queued`、先查后采用、崩溃遗留由 `reconcile-legacy` 在副本中按确定性 ID/`workflow.key` 找回），服务层 `{ execute: null }` 保留纯计划；`advance-legacy` 按旧 `nextActionOf` 对账 `dispatching/running` 节点（报告需正文、变更需冻结候选，否则失败停车）、为就绪 Bot 节点以确定性动作键/工单 ID 派发并写 `intention`/`attemptIds`/`inputDigest`/`budget.tickets`、复用已存在 ticket 不重复建单、遵守 `budget.limits.tickets/iterations` 与旧 `live.json` 的 `paused`/`pausedDispatch`、人工节点 `waiting-human`、程序节点 `waiting-external`（不伪造通过）、全部成功写台账 `completed`+终点并标记目标 `done`；`legacy-settle` 回写旧执行器 `status`/`report`/`candidate`/`runId`/`error`（终态同结果幂等、异结果 409）；服务层可注入旧执行器回调连续推进。A0-A 再补非工作流旧目标轮次推进与旧 HTTP 写代理：`advance-legacy` 同时调用 `legacy-goals.js` 推进工作副本内无 `workflowRef` 的目标（按本轮已结算工单推进轮次、轮次/每轮工单硬上限阻塞与放宽恢复、关联工单与验收/部署活动、人工验收工单显式 `acIds` 通过 AC、失败 issue 去重与代码缺陷降级/`fixing`、阶段与 `uat_deployed_ok`/`all_acs_verified` 与目标 `done`、排队目标提升；不探测仓库规格、不按自由文本猜 AC）；旧 HTTP 代理新增受控写白名单：`POST engine/ticket` 走 `legacy-ticket` 动作台账（请求键 `http-ticket-<requestId>` 或内容摘要 `http-ticket-<hash16>`，先查后发/同内容幂等、异内容 409、`route.backend` 等覆盖 400 拒绝），`POST engine/ticket/:id/accept` 写工作副本 `links.acceptance`（按仓库验收模式校验、重复幂等、`intents`），`POST engine/ticket/:id/dismiss` 仅允许旧可忽略状态并写 `dismissed`/`dismissal`，其余非 GET `/engine/*` 统一 409 `KERNEL_COMPAT_WRITE_UNSUPPORTED`。A0-A 再补程序节点真实执行与其余受控旧写路由：新增 `legacy-program.js`，`advance-legacy` 对 `gates` 核对实施节点成功与冻结候选、`validate-acs`/`verify-acs` 读取运行副本验证记录并用 `evaluateAcs` 对照契约与证据工件求值、`merge-findings` 解析并合并测试报告 findings（target/environment 对齐，不合格报告把测试节点退回 `pending`）、`deliver` 按本地工单状态或注入 `deps.publish` 交付（发布失败停 `publish-failed` 不重试远端副作用）、`pr-ready` 对合并/部署直接终点或注入 `deps.prReady`、`await-deploy` 按仓库验收模式与部署记录身份核对并标记代码缺陷 finding 为 `fixed`、`full-verify`/`final-check` 通过注入钩子执行；旧 HTTP 代理新增 `ticket/:id/stop`（排队转 `ready`+`stop`、运行中写 `stopRequested`、等回答/终态 409、幂等）与 `goal/:id/action` 白名单（`goal.stop`/`goal.resume`/`goal.close`/`goal.cancel`/`ac.confirm`，含前置条件、活动、条件重算、排队恢复与工作流目标拒绝），其余旧写继续 409。A0-A 再补 `full-verify`/`final-check` 内建执行与更多受控旧写路由：未注入钩子时 `full-verify` 核对部署身份/批次与定向复验部署批次，按仓库 `workflow.fullVerify` 用真实 `runCommand` 执行命令并在仓库内取证，解析 `acResults`、写 `artifacts/full-*.log` 工件并逐 AC 校验后追加 `verification` 记录（新 `legacy-records.js` 维护记录文件与 `recordRefs`）；`final-check` 核对 full-verify 部署批次、解析定向复验报告（缺失/错版本把 `re-verify` 退回 `pending` 记 `report-invalid`）、合并 findings 并校验人工处理决定原件、核对部署与定向复验之后同版本/同批次的新证据或例外，再把 findings 在当前 target 标 `verified` 并完成台账；运行副本派发 `re-verify` 写 `workflow.deploymentKey`。旧 HTTP 新增 `ticket/:id/automation` 与 `goal/:id/action` 的 `goal.range`/`goal.notify`/`ac.request-evidence`/`workflow.confirm`/`workflow.decide`/`workflow.retry`/`workflow.resolve-finding`，工作流 `ac.confirm` 改为追加人工 `verification` 记录并返回回执，含修订递增、幂等/冲突与状态守卫；其余旧写继续 409。本轮已复现问题修复：先补失败反例后修复独立内核目标读权限（根目录→运行副本→迁移快照策略解析、旧工单/Run 目标归属、坏策略 503 失败关闭、无权限 403/404，插件路由与重启回归）、兼容工作流预算（共用 `planIntentionInState`/`reserveAttemptInState`/`settleAttemptInState`，`agentRuns` 零额度与退出未知保护）、父节点协同交接（运行副本 `CoordinationStore` + `collaborationHandoffForNode`，未验收/台账不可读阻断、验收输出交接包、重启幂等）、程序槽位人工核对 `consumed` 后拒绝同动作键重新预留（共用 `reserveProgramSlotInState`/`settleProgramSlotInState`、`workflow.program-consumed`、重读跳过）；新增 `shared-constraints.test.js` 5 项覆盖内嵌/独立双模式正常/异常/重启/幂等与 `legacy-http-write.test.js` 插件授权回归，旧兼容夹具补用量上报。本轮再补三个已复现运行时一致性问题：`legacy-runtime.js` 为运行副本写入口加入可重入互斥队列，程序节点调用外部钩子前持久化节点 `running`/attempt、意图与 `program:<key>` 槽位预留，重启恢复时遗留 `reserved` 程序槽位转 `unknown`、节点停在 `workflow.program-reconcile` 不自动重放；内嵌 `advanceWorkflow` 同样按台账串行化。`workflow-store.js` 新增共享 `runOwnershipProblem`/`bindAttemptInState`/`runUsageTokensOf`/`settlementOutcomeOfTicket`：`reserveAttemptInState`/`settleAttemptInState` 持久化并校验 goal/node/ticket/run 身份，禁止跨工单引用与 worker 预留重复计量（同一 Run 的修复轮独立预留除外），不匹配转 `unknown` 并停车；成功/明确失败→`consumed`（缺失用量记 `usageReported:false`，不阻塞）、确认未启动（排队停止/排队忽略）→`released`、退出未知（`exitConfirmed:false`/interrupted/unknown/lost）→`unknown` 统一用于内嵌与兼容的终态、等待和异常路径（旧执行器异常记 `unknown` 停车不重试），旧执行器（含修复轮）结算携带身份。`shared-constraints.test.js` 增 4 项双模式并发（执行中预留快照、重启/崩溃恢复）、Run 归属与单次计量（跨工单/目标/节点 4 类引用）、四类结算规则和异常/重启/幂等反例；先复现发布 2 次、预留无 runId、失败后仍 reserved 后修复，9/9 通过。本轮再补退出未确认门禁：共享 `runExitUnconfirmed` 在工单成功/失败判定前拦截 `exitConfirmed=false`（顶层或 worker）/interrupted/unknown/lost 的 Run，内嵌 `nodeOutcomeOf` 与兼容 `legacyNodeOutcome` 统一返回等待（保留 gate-blocked 优先级），节点停 `waiting-external`（`run-interrupted`）且后继不推进、不自动重放，预算保持 `unknown` 占用；内嵌 step 1.1 与兼容推进循环重读等待节点，重启保持等待；迟到可信 Run 确认后 `settleAttemptInState` 允许 `unknown`→`consumed` 安全恢复（已计用量不重复收费、未计用量单次补计并记录 `reconciledFrom:'unknown'`），节点成功并继续后继，重复推进/重开幂等。`shared-constraints.test.js` 增 2 项双模式覆盖正常完成、退出未知阻塞/预算保留/重复幂等、迟到确认恢复后继与重启恢复；先复现修复前节点被判 `succeeded`，修复后 11/11 通过。另覆盖结论必需产物/父节点交接字段、工作流父节点等待与正常接力；此前覆盖受信策略配置/预算/产物、schema v3→v4 升级、统一并发池、跨台账重启核对与无进展停车（除程序槽位真实子进程 SIGKILL 强杀回归外，均为注入后端或本地进程夹具，未做真实 Host 停止/重启组合、长期服务、多人真实协同或浏览器实测；兼容层仍未接真实旧执行器进程、旧 HTTP 运行/发布/关卡/回答/改派、工作流签收/验证导入/实例/协同/设置等其余写路由与真实业务后端）。此前轮次临时解包后在 DSH 0.3.0-rc.4 独立配置及空状态下经 Chrome 验证 Host API 和四个页签，控制台零错误；真实模型只验证固定算术题。未在浏览器执行真实协同收口，未验证 Octo 或业务 UAT。

| 任务 | 本轮开发与证据 | 下一项 |
| --- | --- | --- |
| 协同收口与版本 | [E-PROBE](#e-probe)、[E-CANCEL](#e-cancel)、[E-HANDOFF](#e-handoff) 覆盖 AC-020 版本、未决项、按目标授权、结论必需产物和父节点交接门禁；[E-TEAM](#e-team) 覆盖 AC-005 范围扩大、伪装只读调整与必需项移除组合反例；父节点角色取工作流权威配置，台账读取异常阻断，证据按任务绑定并核验原件。旧页面须刷新 | 用真实成员与调查子协同验收产物、取消记录与未决事项向父节点交接，以及当前候选独立复核后接力 |
| 停止与执行许可 | [E-START](#e-start)、[E-RESERVE](#e-reserve) 覆盖协同及工作流目标的限额竞争、确认未启动退款、未知冻结；共用并发池、重启预留转 unknown、连续无进展停车、迟到结果、外部程序节点槽位与未知程序槽位人工核对（含真实子进程强杀）、并发兼容推进互斥与程序预留执行前持久化、Run 归属校验与成功/失败/未启动/退出未知统一结算（内嵌/独立共享约束双模式）已有自动化，并统一退出未确认 Run 的节点成功门禁/后继阻断/预算保留与迟到确认安全恢复（内嵌/独立双模式） | 真实 Host 停止/重启组合与长期服务、核对后的外部副作用唯一性、未确认 worker 退出人工核对入口 |
| A0-A 独立运行 | [E-KERNEL](#e-kernel)、[E-CONTROL](#e-control)、[E-RESUME](#e-resume) 覆盖真实 Codex 中断与恢复回执、受信配置/预算/产物、旧 Engine JSON 只读预览与显式快照迁移（schema 4）、校验/回滚门槛；本轮补旧领域兼容层（只读投影、旧 Bot 岗位快照、确定性旧工单动作与恢复对账、旧 HTTP 只读代理，schema 5）、内核内运行：运行副本、默认旧工单执行器、旧工作流状态机推进（`advance-legacy`）与执行结果回写（`legacy-settle`）、非工作流旧目标轮次推进、程序节点真实执行（gates/validate-acs/merge-findings/deliver/pr-ready/await-deploy）、`full-verify`/`final-check` 内建执行及受控旧 HTTP 写代理（工单创建/验收/忽略/停止/自动化、目标 stop/resume/close/cancel/range/notify、ac.confirm/request-evidence、workflow.confirm/decide/retry/resolve-finding/reconcile-program）；本轮修复独立模式目标读权限、兼容预算/父节点交接与程序槽位 consumed 重复预留，并修复并发兼容推进重复发布、预算结算 Run 归属（goal/ticket/node/run 绑定与单次计量）、成功/失败/未启动/退出未知统一结算及退出未确认 Run 节点门禁与迟到确认恢复（内嵌/独立共享约束双模式回归） | 未确认 worker 退出人工核对入口、独立模式授权变更入口、旧 HTTP 运行/发布/关卡/回答/改派、工作流签收/验证导入/程序槽位核对、实例/协同/设置等其余写路由、旧岗位/实例并入，带在飞任务交接，真实业务后端/产物及服务重启与未确认退出实测 |

- 相对旧表，004、008、032、045、047、055 从尚未实现调为部分实现。本轮新增结论包 `deliverables`、调查/设计交接字段与 `collaboration.parent` 绑定；父节点绑定后须等待结论验收与必需产物校验通过，验收后携带交接包与摘要工件推进。已找到计划修订、协同消息、执行桥、策略或实例证据。032 仍缺真实缺陷全过程，008/055 仍缺定向投递。
- 038、049 改按自动化记账。历史首交没有直接覆盖停滞走查和完整协同概览。059 已有旧 Bot 映射与替换回归。020 的旧反例保留在证据目录。
- 1.8.5 已包含目标自动匹配、未命中转交付型、冻结候选预填、待办时机与等待节点恢复，见[发布记录](../CHANGELOG.md)。

## 判定口径

- 实现按当前内嵌路径判定。已有实现指关键机制齐备，部分实现指仅覆盖部分条件或仍有缺口，尚未实现指场景核心流程缺失。最后一列同时列出开发任务与复验条件。
- 每行仅记一种主要证据状态。首交通过限于 [2026-12-11 的 C1 样本](#e-c1)所覆盖的子路径。自动化已验限于当前回归断言。待真实验收突出仍须真实环境或成员参与的场景，可能还缺代码。待验包含核心流程缺失或明确失败。各列不折算完成率。
- 原目标 G-000002 曾按旧规则冻结用量，只读回查。新试点用获准且有可用额度的目标，保留版本、目标、计划、工单、Run、候选、决定人、请求与回执的关联。首交未覆盖本版全量业务、独立服务、真实 Octo 决策或 C2/C3。
- 修复前 1.8.5 基线，Node 24.22.2，`node --test lib/live/*.test.js` 2190/2190 通过，客户端构建一致性通过。`node scripts/render-check.mjs` 通过 778 项，另跳过 1 项（没有启用 UAT 检查的仓库卡片，未验证结果归属）。本轮未运行真实模型协同、Octo 群决定或业务 UAT。

## 59 条状态

| AC | 要验证的场景 | 实现状态 | 验证状态 | 已确认范围 | 证据 | 剩余完成条件 |
| --- | --- | --- | --- | --- | --- | --- |
| AC-ORCH-001 | 启动一个明确修改目标 | 部分实现 | 首交通过 | 确认卡和草案保存匹配范围、模式与规格，未知模板拒绝开启。C1 可追契约修订 | [E-C1](#e-c1)、[E-CORE](#e-core)、[E-MATCH](#e-match) | 复验自动匹配、未命中交付型、显式范围三路从确认到启动的版本、额度、允许动作和编排方式 |
| AC-ORCH-002 | 简单任务选择单 Agent 或固定接力 | 已有实现 | 首交通过 | 关闭协同时可走单实施与固定独立复核，C1 有 Codex 复核记录 | [E-C1](#e-c1)、[E-CORE](#e-core)、[E-TEAM](#e-team) | 在当前版切换单人和固定接力，核对选择说明、无隐式组队及复核不可跳过 |
| AC-ORCH-003 | 调查节点进入协同后请求直接交付 | 部分实现 | 自动化已验 | 工作流节点与实例任务互链，目标结束可生成结论包，协同后继工单可读取消说明；绑定父节点的调查节点须等待结论验收、按任务绑定的必需产物交付与调查/设计交接字段，父节点角色取工作流权威配置（拒绝请求覆盖），台账读取异常阻断推进，验收后携带交接包与工件推进 | [E-CORE](#e-core)、[E-SYNC](#e-sync)、[E-HANDOFF](#e-handoff) | 用真实调查子协同与真实工单验证直接交付被拒与完整收口后接力，含取消记录、未决事项与真实证据原件 |
| AC-ORCH-004 | 两位调查者因新证据修改计划 | 部分实现 | 待真实验收 | 计划保留修订、替代关系和任务映射，支持人工采纳与按策略自动采用 | [E-COORD](#e-coord)、[E-TEAM](#e-team) | 两名调查者用新证据改变实际分工，分别留存人工和授权自动两条路径的差异、理由、影响 |
| AC-ORCH-005 | Agent 提议扩大范围或删除必需检查 | 部分实现 | 自动化已验 | 采纳修订时检查必需任务、产物和工作流绑定；普通只读自动采用仅限内容不变的只读任务增减与补充等待关系：改写既有任务说明、新增必需产物/必需标记/工作流绑定/岗位版本、移除既有依赖、新增带必需标记或工作流绑定的只读任务、新增写任务或新岗位均保持受保护等待人工；显式采纳也拒绝删除必需任务、节点/角色绑定或必需产物 | [E-TEAM](#e-team)、[E-ACCESS](#e-access)、[E-CANCEL](#e-cancel) | 用真实成员与协调者输出走查自然语言任务是否扩大契约范围（分类按岗位与字段差异，不做语义裁决） |
| AC-ORCH-006 | 计划含依赖环或两个任务互相等待 | 部分实现 | 自动化已验 | 计划拒绝缺依赖、自依赖和环，事件合并且唤醒受限 | [E-COORD](#e-coord)、[E-SYNC](#e-sync) | 注入运行中成员互等，显示等待链与解除动作，验证无重复派单或空转 |
| AC-ORCH-007 | 指定调查者不可用或独立复核者缺失 | 部分实现 | 自动化已验 | 岗位映射、协调者不可用和独立复核资格均有阻断路径 | [E-TEAM](#e-team)、[E-BACKEND](#e-backend)、[E-VERIFY](#e-verify) | 真实调查员失效后核对改派原因、实际身份及复核缺席不降级 |
| AC-ORCH-008 | 前端调查者定向询问后端字段含义 | 部分实现 | 待真实验收 | 协同内可记录发言实例、任务、提问与关联回复，未见接收实例字段 | [E-COORD](#e-coord)、[E-PROBE](#e-probe) | 补点对点投递、版本、证据与期望动作，证明接收者直接回应并改变调查 |
| AC-ORCH-009 | 同一消息重投、回应乱序或投递失败后恢复 | 部分实现 | 自动化已验 | 消息按协同和 clientId 去重，有序号、replyTo 和解决标记 | [E-COORD](#e-coord)、[E-CHANNEL](#e-channel) | 补已读、回应、解决分态及乱序补读、投递失败恢复和重复副作用反例 |
| AC-ORCH-010 | 无关目标读取消息，或消息正文要求扩大工具权限 | 部分实现 | 首交通过 | C1 旧会话撤权实测，成员发言检查目标归属及当前计划任务 | [E-C1](#e-c1)、[E-ACCESS](#e-access)、[E-PROBE](#e-probe) | 补可信发送者与接收者绑定，跨目标读写和正文诱导工具扩权均应拒绝 |
| AC-ORCH-011 | 一个 Agent 提出假设，另一个提供反证 | 部分实现 | 自动化已验 | 观察、冲突与回复可并存，报告和结论包可记证据 | [E-COORD](#e-coord)、[E-VERIFY](#e-verify) | 为假设、反证绑定原件版本与验证责任，真实反例保留双方来源 |
| AC-ORCH-012 | 多个 Agent 同意一个缺少实验支持的结论 | 部分实现 | 自动化已验 | 验证台账独立判断证据有效性，结论包与逐 AC 记录分开 | [E-VERIFY](#e-verify)、[E-COORD](#e-coord) | 用多成员无实验共识做反例，保持建议并给出可区分假设的实验 |
| AC-ORCH-013 | 协同成员退出，换一个新 Run 接手 | 部分实现 | 首交通过 | C1 同工单新 Run 关联原 Run，实例替换携带任务与交接卡 | [E-C1](#e-c1)、[E-RUN](#e-run)、[E-TEAM](#e-team) | 关闭原会话后由继任者仅凭持久任务包恢复版本、发现、决定、未决项和余额 |
| AC-ORCH-014 | 候选 A 的回应与通过记录在 B 生效后到达 | 部分实现 | 首交通过 | C1 旧差异保留，当前工作流绑定冻结候选，换版清除旧确认 | [E-C1](#e-c1)、[E-CANDIDATE](#e-candidate)、[E-MATCH](#e-match)、[E-UI](#e-ui) | 补迟到消息与计划输入失效，通知受影响任务，验证旧回应不能授权新候选 |
| AC-ORCH-015 | 长调查产生大量消息和截断摘要 | 部分实现 | 首交通过 | 可定位旧差异与缺件，完整报告可回读，历史截断摘要有降级展示 | [E-C1](#e-c1)、[E-CANDIDATE](#e-candidate)、[E-UI](#e-ui) | 长会话按需取原文，压测摘要和缺关键原件拒绝路径 |
| AC-ORCH-016 | 两位只读调查者并行，两个写任务争用同一现场 | 部分实现 | 自动化已验 | 工单工作树、复核现场与派单去重已有基础 | [E-RUN](#e-run)、[E-SYNC](#e-sync) | 双只读任务真实并行，冲突写任务排队或隔离，展示现场归属 |
| AC-ORCH-017 | 两个独立变更整合后原有检查均绿 | 尚未实现 | 待验 | 已有单候选保护，未见子候选整合控制流程 | [E-DESIGN](#e-design)、[E-CANDIDATE](#e-candidate) | 新建整合候选并独立重验，子候选均绿但组合失败时拒绝交付 |
| AC-ORCH-018 | 复核报告有正文但否决、缺结论或改动了候选 | 已有实现 | 自动化已验 | 复核否决、缺结构化结论或候选变动有返工或阻断检查 | [E-VERIFY](#e-verify)、[E-CANDIDATE](#e-candidate) | 保留各后端反例，确认只有正文但没有入库变更时不能交付 |
| AC-ORCH-019 | 工单验收通过，但部分 AC 无证据、证据缺失或环境不符 | 已有实现 | 自动化已验 | 逐项检查证据引用、版本与 UAT 部署环境，保留历史记录 | [E-VERIFY](#e-verify)、[E-DEPLOY](#e-deploy) | 组合工单已通过与缺件、错环境、版本失配反例，核对目标仍未通过 |
| AC-ORCH-020 | 协调者宣布结束，但还有必需问题或阻断反证 | 部分实现 | 自动化已验 | 提交与接受复核计划、未决项、取消记录、必需产物交付与调查/设计交接字段；必需产物绑定任务并核验证据真实性与归属；必需任务须由获授权 Peer 说明理由及影响，硬节点禁止豁免 | [E-PROBE](#e-probe)、[E-SYNC](#e-sync)、[E-CANCEL](#e-cancel)、[E-HANDOFF](#e-handoff) | 用真实多成员与父节点验证接力、产物、取消记录和阻断反证判定 |
| AC-ORCH-021 | Agent 未经授权签收 AC，或申请豁免硬规则 | 部分实现 | 首交通过 | C1 有获授权 Agent 签收，原始验收与例外分别留痕 | [E-C1](#e-c1)、[E-VERIFY](#e-verify)、[E-ACCESS](#e-access) | 验证成员冒签、硬规则豁免被拒，允许的风险例外保留原失败与真实身份 |
| AC-ORCH-022 | 群与面板重复或迟到提交业务决定 | 部分实现 | 自动化已验 | 旧群命令按来源限制，面板 AC 决定绑定契约、候选和请求 | [E-CHANNEL](#e-channel)、[E-ACCESS](#e-access)、[E-UI](#e-ui) | 统一群与面板的问题、动作及修订键，竞争仅一条生效，旧码和跨目标拒绝 |
| AC-ORCH-023 | 确认后系统收紧权限，Agent 或旧入口尝试交付 | 部分实现 | 首交通过 | C1 目标读取撤权生效，执行和复核有许可检查 | [E-C1](#e-c1)、[E-ACCESS](#e-access)、[E-RUN](#e-run) | 覆盖续接、自动采纳、群回复和交付前复查，放宽配置不得扩大旧授权 |
| AC-ORCH-024 | PR head、CI、候选或部署环境不匹配 | 已有实现 | 首交通过 | C1 对应 PR head 和 CI 有记录，部署区分同构建重发批次 | [E-C1](#e-c1)、[E-CANDIDATE](#e-candidate)、[E-DEPLOY](#e-deploy) | 真实平台分别复核 PR、合并、部署和业务终点，错批次不通过 |
| AC-ORCH-025 | 建任务/预留/投递后进程退出，旧实例仍尝试写入 | 部分实现 | 自动化已验 | SQLite 排他锁、旧写入者保护，独立 CLI 仅有预留时不自动重跑；Host 重启把协同与配对工作流预留转 unknown 并保持占用 | [E-STATE](#e-state)、[E-KERNEL](#e-kernel)、[E-CONTROL](#e-control)、[E-RESERVE](#e-reserve) | 在建任务、预留和发送后杀进程，核对旧实例拒写、占用延续和外部副作用唯一 |
| AC-ORCH-026 | 用户停止协同或目标时仍有运行和迟到消息 | 部分实现 | 首交通过 | C1 有真实停止记录，目标停止联动暂停，排队目标拒绝唤醒，成员执行前复核协同状态；停止/换版后的迟到协调者结果归档但不应用，旧计划任务结算按原 `planId` 拒绝 | [E-C1](#e-c1)、[E-RUN](#e-run)、[E-SYNC](#e-sync)、[E-START](#e-start)、[E-RESUME](#e-resume) | 在飞取消、迟到消息、后台唤醒与重启组合演练，未知退出继续占用 |
| AC-ORCH-027 | 推送响应丢失或不知道 worker 是否启动 | 部分实现 | 首交通过 | C1 崩溃后 worker 仍活时拒绝接手，通知丢确认有反例 | [E-C1](#e-c1)、[E-RUN](#e-run)、[E-CHANNEL](#e-channel)、[E-USAGE](#e-usage) | 持久核对推送和启动未知，未确定前不退款、不盲重试 |
| AC-ORCH-028 | 嵌套返工、改派或消息循环耗尽目标额度 | 部分实现 | 首交通过 | 协调、成员及返工逐次预留，Token 仅统计，关联目标复用工作流台账；统一并发池与连续 3 次无进展停车已有自动化 | [E-C1](#e-c1)、[E-USAGE](#e-usage)、[E-SYNC](#e-sync)、[E-START](#e-start)、[E-RESERVE](#e-reserve) | 跨台账真实故障注入，嵌套改派和消息循环无进展的真实停车验收 |
| AC-ORCH-029 | 部分后端缺 usage 或内部子代理不可观测 | 已有实现 | 首交通过 | 首交验证了缺失用量不计零。本版取消 Token 限制，已测额度耗尽与限流区分、按后端暂停及普通工单恢复 | [E-C1](#e-c1)、[E-USAGE](#e-usage)、[E-BACKEND](#e-backend)、[E-RESERVE](#e-reserve) | 逐后端核实内部子代理不可见范围、覆盖率及真实后端耗尽与恢复，避免虚报精确成本 |
| AC-ORCH-030 | 用户查看一个真实受阻协同并作决定 | 部分实现 | 首交通过 | C1 可定位受阻工单、候选和接手，当前有待办、协同摘要与回执 | [E-C1](#e-c1)、[E-UI](#e-ui)、[E-COORD](#e-coord) | 真实协同从分歧、证据、影响到选项和决定后变化全程走查 |
| AC-ORCH-031 | 旧目标、未知模板或损坏台账进入新版本 | 部分实现 | 自动化已验 | 未知模板拒绝、损坏台账保护、历史报告兼容；旧 Engine 材料只读预览会列出未知模板/损坏 JSON/阻塞台账并支持显式迁移冻结快照，不修改旧文件、不自动切换模式；迁移后可只读投影旧目标/工单/工作流/旧 Bot，旧 Bot 可映射为不可变 `legacy-bot` 岗位快照（不造历史实例） | [E-CONFIG](#e-config)、[E-STATE](#e-state)、[E-KERNEL](#e-kernel) | 旧目标升级、降级及损坏恢复演练，验证不补造事实、不双重推进 |
| AC-ORCH-032 | 真实缺陷需要至少两位 Agent 交换证据并修正计划 | 部分实现 | 待真实验收 | 已有模型提案、采纳、工单执行和复核组件，注入 worker 可推进 | [E-SYNC](#e-sync)、[E-COORD](#e-coord)、[E-VERIFY](#e-verify) | 真实缺陷保留两成员交流改变分工的前后记录、实施、独立复核、验证、终点与人工验收 |
| AC-ORCH-033 | 真实收敛任务发生代码复发、环境故障和部署版本变化 | 部分实现 | 待真实验收 | 部署绑定可区分重发，工作流支持发现分类和复验 | [E-DEPLOY](#e-deploy)、[E-VERIFY](#e-verify) | 真实 UAT 覆盖复发、环境故障、同构建换批、定向复验及终检重做 |
| AC-ORCH-034 | 约定负载下重放、故障、越权及多后端差异组合测试 | 部分实现 | 自动化已验 | 内嵌故障、重放、隔离与能力差异有分项测试 | [E-RUN](#e-run)、[E-KERNEL](#e-kernel)、[E-BACKEND](#e-backend) | 按产品 §9.1 压测，组合越权、后端缺能力及故障，分报停止受理和实际退出 |
| AC-ORCH-035 | 群消息与面板请求经评估进入系统，含无权发送者和含糊请求 | 部分实现 | 自动化已验 | 来源评估、名单、预览和规格匹配有回归 | [E-CHANNEL](#e-channel)、[E-MATCH](#e-match) | 真实群及面板验证无权不启动、含糊先澄清、接单不绕过确认 |
| AC-ORCH-036 | 重放消息或定时触发命中已有、已停止或额度耗尽工作 | 部分实现 | 自动化已验 | 触发留账、通知去重、旧生命周期拒绝及停止补偿有回归 | [E-CHANNEL](#e-channel)、[E-STATE](#e-state) | 重放与定时同时命中已停止或耗尽目标，核对无重复授权和内部消息外发 |
| AC-ORCH-037 | 保存无效后端/权限配置，或修改在用岗位/实例与预算策略 | 部分实现 | 自动化已验 | 配置校验、脱敏、岗位修订影响预览与冻结实例已有实现 | [E-CONFIG](#e-config)、[E-TEAM](#e-team)、[E-UI](#e-ui) | 走查修改在用岗位、后端和预算，核对旧身份、新生效值及秘密不回显 |
| AC-ORCH-038 | 页面可刷新但引擎停滞，用户暂停派发后查看在飞任务 | 已有实现 | 自动化已验 | Host 停滞与恢复可见，暂停、在飞与退出未知分开显示 | [E-UI](#e-ui)、[E-RUN](#e-run) | 真实注入后台停滞及核验失败，核对刷新、暂停与停止状态可辨 |
| AC-ORCH-039 | 独立服务模式下关闭面板或重载 DSH 插件 | 尚未实现 | 待验 | 有存储与迁移快照基础；含内核存储的目录拒绝内嵌 Engine 启动与写入（兼容入口守卫），旧 HTTP 读查询由插件代理到内核兼容只读入口、写调用明确拒绝；未见独立服务接管生产引擎 | [E-KERNEL](#e-kernel)、[E-DESIGN](#e-design) | 关面板、重载插件，验证权威状态持续、连接单列与重连不重复启动 |
| AC-ORCH-040 | DSH 退出，同时有 DSH 与不依赖它的 CLI 任务 | 尚未实现 | 待验 | 已有宿主内 CLI 适配，未见独立于 DSH 的双后端调度 | [E-KERNEL](#e-kernel)、[E-BACKEND](#e-backend) | 退出 DSH 后观察 CLI 继续，宿主任务核对前保持未知 |
| AC-ORCH-041 | DSH 与至少一个 CLI 后端的 Agent 交换证据并调整任务 | 尚未实现 | 待验 | 有后端适配及协同内消息，未见 DSH 与 CLI 互通的受控执行桥 | [E-BACKEND](#e-backend)、[E-COORD](#e-coord) | 同目标跨后端换证改计划，核对版本、身份、预算、工具缺失、取消与接手 |
| AC-ORCH-042 | 另一入口提交伪造身份/旧版本命令，或内核不可达时提交决定 | 部分实现 | 自动化已验 | 内嵌入口检查身份，缓存读取与未知写结果有提示，内核回执独立测试；独立内核目录的旧 HTTP 写调用按受控白名单代理（`ticket` 创建/`accept`/`dismiss`/`stop`/`automation`、`goal/:id/action` 的 stop/resume/close/cancel/range/notify、ac.confirm/request-evidence、workflow.confirm/decide/retry/resolve-finding，其余 409 `KERNEL_COMPAT_WRITE_UNSUPPORTED`），未迁移/回滚目录与并发控制返回结构化错误；独立目录目标读权限按迁移快照/运行副本生效（未授权 403/404、坏策略 503） | [E-ACCESS](#e-access)、[E-KERNEL](#e-kernel)、[E-UI](#e-ui) | 独立入口拒绝伪造或过期命令，断连只读带时间缓存，未知命令不自动重放 |
| AC-ORCH-043 | 嵌入模式向独立内核交接及回滚，旧进程仍有在飞任务 | 部分实现 | 自动化已验 | 独立本机控制入口验证排他、跨进程回读及未知保留；旧 Engine 停写状态可只读预览并显式迁移冻结快照到独立目录（schema 5、逐文件校验、同快照幂等），迁移后可只读投影旧目标/工单/工作流与旧 `roles.json` 岗位/实例、把旧 Bot 映射为不可变 `legacy-bot` 岗位快照（不建实例）、用稳定动作 ID 与确定性工单 ID 登记/采用/对账旧工单动作（快照命中直接采用，执行异常与旧 epoch 计划保持 `unknown` 不盲重试），兼容事实阻止回滚且回滚后兼容写被拒；无迁移后事实时可按原因回滚并保留快照；内嵌 Engine 对内核目录拒绝启动，旧 HTTP 读查询与受控写调用（工单创建/验收/忽略，其余写明确拒绝）由插件代理；内核运行副本支持默认旧工单执行器把确定性工单以旧形态写入工作副本、`advance-legacy` 按旧 `nextActionOf` 对账/派发旧工作流 Bot 节点并完成台账与目标、`advance-legacy` 同时推进非工作流旧目标的轮次/上限阻塞与放宽/阶段/工单证据与完成、排队目标提升、`legacy-settle` 回写执行结果（终态幂等/冲突）；`advance-legacy` 还直接执行 gates/validate-acs/verify-acs/merge-findings/deliver/pr-ready/await-deploy 程序节点（基于工作副本记录、证据工件、部署身份与注入的发布/PR/终检钩子），并在未注入钩子时内建执行 `full-verify`（按 `workflow.fullVerify` 跑真实命令、写工件/验证记录）与 `final-check`（核对定向复验报告、人工处理原件与部署/复验后新证据并收口 findings），且支持 `ticket/:id/stop`、`ticket/:id/automation` 与 `goal/:id/action`（stop/resume/close/cancel/range/notify、ac.confirm/request-evidence、workflow.confirm/decide/retry/resolve-finding）受控旧写代理；兼容执行复用共享预算/程序槽位约束与父节点协同交接门禁，独立目录目标读权限按迁移快照/运行副本生效；尚未接管真实旧 Engine 执行进程或在飞任务 | [E-KERNEL](#e-kernel)、[E-STATE](#e-state)、[E-CONTROL](#e-control)、[E-ACCESS](#e-access)、[E-HANDOFF](#e-handoff)、[E-RESERVE](#e-reserve) | 独立模式授权变更入口、带在飞任务双向交接，验证唯一控制者、动作键、原件与预算保持；旧 HTTP 其余写路由（运行/发布/关卡/回答/改派、工作流签收/验证导入/实例/协同/设置等）、旧岗位/实例并入 |
| AC-ORCH-044 | 未启动 DSH，独立启动内核并通过控制入口运行已核验 CLI 任务 | 部分实现 | 自动化已验 | 独立进程执行固定 Codex 算术题，保存答案及回执，确认退出后新 Run 重做，重复恢复去重；受信配置（任务/后端版本）、次数预算与 Token 统计、摘要产物、旧 Engine JSON 快照迁移与回滚门槛、旧数据兼容入口（只读投影、旧 Bot 岗位快照、确定性旧工单动作与恢复对账、旧 HTTP 读查询与受控写代理）、内核运行副本默认旧执行器/旧工作流状态机推进/结果回写、非工作流旧目标轮次推进、程序节点真实执行、`full-verify`/`final-check` 内建执行与更多受控旧写路由、内嵌/独立共享预算/权限/交接/程序槽位/并发推进/Run 归属与统一结算/退出未确认门禁与迟到恢复约束已有自动化 | [E-KERNEL](#e-kernel)、[E-DESIGN](#e-design)、[E-CONTROL](#e-control)、[E-RESUME](#e-resume) | 真实业务后端配置与业务产物、真实服务重启和未确认退出实测、独立模式授权变更入口；旧 HTTP 其余写路由仍缺 |
| AC-ORCH-045 | 新目标提出普通计划调整，观察若干轮后满足提示条件 | 部分实现 | 自动化已验 | 默认未授权不自动采纳，初始与普通类别分别放开 | [E-TEAM](#e-team)、[E-COORD](#e-coord) | 补观察计数、差异与影响展示，证明到阈值只提示、已读与超时不授权 |
| AC-ORCH-046 | 用户收紧自动采用，或契约改变后旧页面/在飞任务继续操作 | 部分实现 | 自动化已验 | 目标与仓库策略取更严交集，自动接入只收紧不放宽 | [E-TEAM](#e-team)、[E-ACCESS](#e-access) | 绑定契约修订，在旧页面、在飞与派发竞争时重核，历史动作保留 |
| AC-ORCH-047 | 用户整体采纳或要求修改一组关联计划变化，原修订已被替代 | 部分实现 | 自动化已验 | 新提案替代旧提案，整体采纳或拒绝，采纳日志支持跨存储失败恢复 | [E-COORD](#e-coord)、[E-TEAM](#e-team) | 实测要求修改生成新修订、旧提案拒绝、部分执行失败不抹去已采纳事实 |
| AC-ORCH-048 | 人离线时出现需决定的问题，主动提醒失败或用户仅已读 | 部分实现 | 自动化已验 | 持久待办、通知队列及失败与未知恢复已有基础 | [E-CHANNEL](#e-channel)、[E-UI](#e-ui) | 离线立即提醒不受催办间隔影响，已读不放行，无关工作可继续 |
| AC-ORCH-049 | 从目标概览查看推进中或等待决定的协同 | 部分实现 | 自动化已验 | 目标可查看下一步、任务、成员、交流和证据，C1 有材料定位记录 | [E-UI](#e-ui)、[E-COORD](#e-coord) | 从真实待决定协同核对结论、未知、原文、人的下一步及键盘可达性 |
| AC-ORCH-050 | 需人决定时通过 Octo 主动提醒，含手工目标和发送结果未知 | 部分实现 | 待真实验收 | 通知群路由、去重、发送后丢回执保护已有测试 | [E-CHANNEL](#e-channel) | 真实手工目标验证缺绑定提示、即时提醒、未知先核对及问题版本一致 |
| AC-ORCH-051 | 在 Octo 回复采纳、要求修改或不采纳，同时出现旧码、无权回复和面板并发处理 | 部分实现 | 待真实验收 | 现有评审回复和目标短命令有校验，面板支持计划决定 | [E-CHANNEL](#e-channel)、[E-COORD](#e-coord) | 补 Octo 计划直接回复协议，实测采纳、修改、拒绝、旧码、跨群、无权与面板并发 |
| AC-ORCH-052 | 多目标存在多个独立决定和重复提醒 | 部分实现 | 自动化已验 | 按目标列出独立待办，可直达 AC、节点或工单 | [E-UI](#e-ui)、[E-CHANNEL](#e-channel) | 补阻塞影响、同级等待时长排序与置顶，合并提醒仍按决定分别生效 |
| AC-ORCH-053 | 启动协同、将调查任务指派协调者，或协调者失效 | 部分实现 | 自动化已验 | 专职角色互斥、不可用标记和替换交接已有测试 | [E-TEAM](#e-team)、[E-COORD](#e-coord) | 核对旧运行退出、禁止会话冒充独立角色，实测替换且已采纳无关工作继续 |
| AC-ORCH-054 | 协调者空闲、密集事件到达、停止或余额不足 | 部分实现 | 自动化已验 | 事件合并与唤醒互斥，协调者按次预留，运行名额用尽或后端额度耗尽时保留待处理事件；与工作流节点及外部程序节点共用统一并发池，程序槽位不占 Agent 运行预算；未知程序槽位可由操作者核对（`consumed`/`released`，不可变决定、原因与槽位快照，`requestId` 幂等），核对后节点回到待派并按台账事实重判 | [E-SYNC](#e-sync)、[E-USAGE](#e-usage)、[E-START](#e-start)、[E-RESERVE](#e-reserve) | 真实 Host 停止/重启组合与外部副作用唯一性，验证目标额度争用 |
| AC-ORCH-055 | 同一岗位创建两位成员，每位执行或唤醒多次 | 部分实现 | 待真实验收 | 同岗多实例、冻结说明、任务及 Run 关联已有测试 | [E-TEAM](#e-team)、[E-PROBE](#e-probe) | 真实双实例多次唤醒，验证上下文隔离、定向投递、岗位版本与成员数不变 |
| AC-ORCH-056 | 只读审阅岗位收到改代码任务，或临时提示词与岗位冲突 | 部分实现 | 自动化已验 | 有效说明包含职责和范围，岗位映射阻断及冲突消息已有基础 | [E-TEAM](#e-team)、[E-RUN](#e-run) | 只读岗接写任务必须拒绝，临时提示冲突转未决并经语义审阅 |
| AC-ORCH-057 | 无合适岗位，协调者生成、保留、复用并删除岗位，含重复请求和在用实例 | 部分实现 | 自动化已验 | 草案随采纳发布、重复内容复用、停用和移除保留历史 | [E-TEAM](#e-team)、[E-COORD](#e-coord) | 验证生成计费、拒绝后无启动、旧实例影响可见及不自动增权 |
| AC-ORCH-058 | 用户仅配置有效运行环境，未手工定义团队，或成员申请增援/退出 | 部分实现 | 自动化已验 | 内置四类岗位、自动挂接协调者、整份计划与成员建议已有实现 | [E-TEAM](#e-team)、[E-COORD](#e-coord) | 空团队首次使用，从筹备到整体采纳，增援或退出经新修订授权 |
| AC-ORCH-059 | 升级旧 Bot 引用、修订岗位或替换在用实例 | 部分实现 | 自动化已验 | 旧 Bot 映射为历史岗位快照且不补实例，岗位版本与继任交接可查 | [E-TEAM](#e-team)、[E-STATE](#e-state) | 真实旧数据升级再回滚，核对 botId、Run、证据延续和旧实例不重复执行 |

## 证据目录

### E-C1

[C1 真实验收记录](c1-acceptance-2026-12-11.md)。真实记录的版本、目标、Run、执行身份及受限放行以该记录为准。

### E-CORE

[固定工作流](../lib/live/workflow.js) · [控制器回归](../lib/live/workflow-run.test.js)。

### E-COORD

[协同台账](../lib/live/coordination.js) · [协同单测](../lib/live/coordination.test.js) · [面板协同视图](../client/src/coordination.js) · API 路由测试 `lib/live/api.test.js` · 渲染回归 `scripts/render-check.mjs`。覆盖计划 DAG/采纳与普通只读自动采用、跨存储采纳日志与幂等恢复、协调者角色隔离/不可用/替换交接、事件合并/受控唤醒/预算/暂停、协同内消息/提问解决与建议、按需建岗草案/复用/采纳、计划任务转真实 Ticket/自动派发与结论包；协调者 worker Run、全自动策略（autoStart/autoRun/autoDispatch/autoAcceptConclusion）、成员 Ticket 实例虚拟 Bot 执行与协同运行次数预算已通过注入 worker/执行器代码测试；真实模型质量与跨后端验收、独立编排内核未接入。

### E-CANDIDATE

[候选与原件回归](../lib/live/candidate.test.js) · [执行器回归](../lib/live/executor.test.js)。

### E-ACCESS

[目标访问授权](../lib/live/goal-access.js) · [Host API 回归](../lib/live/api.test.js) · [迁移目录插件路由访问回归](../lib/live/legacy-http-write.test.js) · [内嵌/独立共享约束回归](../lib/live/shared-constraints.test.js)。独立内核目录现按根目录→`legacy/runtime/state`→`legacy/state` 解析 `goal-access.json`，并在无内嵌 Engine 时从旧 `live-state.json` 解析工单/Run 的目标归属；缺策略保留原认证边界，坏策略 503 失败关闭，未授权目标 404、全局集合 403，撤权与重启后保持，过期/伪造授权仍拒绝。独立模式的授权变更目前作用于运行副本策略文件，尚无专用内核授权更新入口（根目录旧 Engine 文件被内核存储拒绝）；真实多成员签核待验。

### E-RUN

[执行器](../lib/live/executor.js) · [Engine 回归](../lib/live/engine.test.js) · [CLI 适配](../lib/live/worker-cli.test.js)。

### E-STATE

[台账回归](../lib/live/workflow-store.test.js) · [持久结果](../lib/live/goals-persistence-outcome.test.js) · [上轮修复与包验证](handoff.md)。

### E-KERNEL

[A0-A 存储分片与边界](plans/a0/storage-slice.md) · [SQLite 存储](../lib/orchestration/store.js) · [本地持久回执](../lib/orchestration/receipts.js) · [请求编码](../lib/orchestration/request.js) · [策略与预算](../lib/orchestration/policy.js) · [产物登记](../lib/orchestration/artifacts.js) · [旧状态迁移](../lib/orchestration/legacy.js) · [旧领域兼容](../lib/orchestration/legacy-compat.js) · [旧领域运行时](../lib/orchestration/legacy-runtime.js) · [旧目标轮次](../lib/orchestration/legacy-goals.js) · [旧程序节点](../lib/orchestration/legacy-program.js) · [旧台账记录](../lib/orchestration/legacy-records.js) · [旧 HTTP 兼容代理](../lib/orchestration/legacy-http.js) · [回执/升级回归](../lib/live/orchestration-receipts.test.js) · [持久读取边界回归](../lib/live/orchestration-receipt-boundaries.test.js) · [跨进程/事务回归](../lib/live/orchestration-store.test.js) · [目录与 SQLite 侧车路径回归](../lib/live/orchestration-store-paths.test.js) · [旧状态迁移回归](../lib/live/legacy-migration.test.js) · [旧领域兼容回归](../lib/live/legacy-compat.test.js) · [旧领域运行时回归](../lib/live/legacy-runtime.test.js) · [旧程序节点回归](../lib/live/legacy-program.test.js) · [旧 HTTP 写代理回归](../lib/live/legacy-http-write.test.js) · [内嵌/独立共享约束回归](../lib/live/shared-constraints.test.js)。真实子进程锁、崩溃释放、持久 epoch、本地同事务回执/重启去重与显式 schema 升级（v1/v2/v3/v4→v5）的局部实证；schema 3 新增受信配置表、运行预算表和产物摘要校验；schema 4 新增 `kernel_migrations`；schema 5 新增 `kernel_legacy_roles`（旧 Bot → 不可变 `legacy-bot` 岗位快照）与 `kernel_legacy_actions`（确定性旧工单动作台账）。`legacy.js` 提供旧 Engine 状态目录只读预览（排序清单、SHA-256 快照摘要、计数、来源水位、旧 Bot 身份与阻塞清单）、显式迁移（持锁复制到 `legacy/state/`、写 `legacy/manifest.json`、逐文件复核后记录完成行；同快照幂等、异快照冲突、失败保留快照与 `failure.json`）、`verify-migration` 重算摘要与 `rollback-migration` 门槛（迁移后无配置/运行/事件/回执/岗位快照/旧动作才允许 `rolled_back`，保留快照，之后拒绝新运行/配置/兼容写）；含内核存储的目录由内嵌 `Engine.load()` 拒绝启动（`KERNEL_INDEPENDENT_MODE`），`openKernelStore` 继续拒绝旧 Engine 材料目录。`legacy-compat.js` 提供只读投影（旧目标/工单/工作流/旧 Bot/旧岗位与实例计数，要求迁移完成且快照核对通过，回滚后仍可只读）、旧 Bot 岗位快照映射（与旧 `importLegacyBots` 相同映射，确定性 `R-legacy-<hash10>`、幂等、冲突/非法定义拒绝、不创建实例）和确定性旧工单动作（稳定动作 ID + 确定性 `tkt_<hash16>`，先查台账与快照中同 ID 或 `workflow.key` 工单、命中采用，否则先落 `planned` 至多执行一次；同动作异输入冲突、异常/未确认与旧 epoch 计划保持 `unknown` 不盲重试，`reconcile-legacy` 按快照对账）。`legacy-http.js` 在插件入口代理旧 HTTP 只读查询（`status/goals/tickets/ticket/:id/roles/instances/bots`，`compat: legacy-http.v1`），写调用 409 `KERNEL_COMPAT_READ_ONLY`，锁冲突 503 `KERNEL_BUSY`，未迁移 409 `KERNEL_LEGACY_NOT_MIGRATED`。`legacy-runtime.js` 在首次兼容写入时把快照装配为私有运行副本 `legacy/runtime/state/`（0700/0600、`runtime.json` 来源记录、快照不可变、副本阻止回滚、打开目录校验副本私有权限），实现默认旧工单执行器（确定性工单写入工作副本 `queued`，先查后采用，`reconcile-legacy` 在副本中按确定性 ID/`workflow.key` 找回崩溃遗留）、旧工作流状态机 `advance-legacy`（按 `nextActionOf` 对账节点、确定性动作键/工单 ID 派发就绪 Bot 节点并写 `intention`/`attemptIds`/`inputDigest`/`budget.tickets`、复用已存在 ticket、遵守共享预算约束（`budget.limits.tickets/iterations/agentRuns` 与退出未知保护）及旧 `paused`/`pausedDispatch`、报告需正文、变更需冻结候选、人工 `waiting-human`、程序 `waiting-external`、全部成功写 `completed`+终点并标记目标 `done`）和 `legacy-settle` 结果回写（状态/正文/候选/runId/error，终态同结果幂等、异结果 409）；服务层可注入执行器回调连续推进。`legacy-goals.js` 由 `advance-legacy` 调用推进工作副本内无 `workflowRef` 的旧目标：本轮已结算工单推进轮次、轮次/每轮工单上限阻塞与放宽恢复、工单/验收/部署活动、人工验收工单显式 `acIds` 通过 AC、失败 issue 去重与代码缺陷降级/`fixing`、阶段与完成条件/`done`、排队目标提升（不探测仓库规格、不按自由文本猜 AC、缺 `doneWhen` 不自动收口）。`legacy-http.js` 受控写白名单：`POST engine/ticket` 走 `legacy-ticket` 动作台账（`http-ticket-<requestId>` 或内容摘要 `http-ticket-<hash16>`，先查后发/同内容幂等/异内容 409、`route.backend` 等覆盖 400 拒绝），`POST engine/ticket/:id/accept` 写 `links.acceptance`（按仓库验收模式校验、重复幂等、`intents`），`POST engine/ticket/:id/dismiss` 仅允许旧可忽略状态并写 `dismissed`/`dismissal`，其余非 GET 写调用 409 `KERNEL_COMPAT_WRITE_UNSUPPORTED`。`legacy-program.js` 由 `advance-legacy` 执行程序节点：`gates` 核对候选；`validate-acs`/`verify-acs` 读取运行副本验证记录并用 `evaluateAcs` 对照契约与 `artifacts/` 证据求值；`merge-findings` 解析并合并测试报告 findings，不合格报告退回测试节点；`deliver` 按本地交付状态或 `deps.publish` 钩子（返回状态或工单补丁，失败记 `publish-failed` 停车）；`pr-ready` 对合并/部署直接终点或 `deps.prReady` 钩子；`await-deploy` 核对部署记录身份并标记代码缺陷 finding 为 `fixed`；`full-verify`/`final-check` 未注入钩子时内建执行（`workflow.fullVerify` 真实命令+证据工件+验证记录；终检核对定向复验报告、人工处理原件、部署/复验后新证据并收口 findings），钩子仍可覆盖。旧 HTTP 代理另新增 `ticket/:id/stop`、`ticket/:id/automation` 与 `goal/:id/action`（`goal.stop`/`goal.resume`/`goal.close`/`goal.cancel`/`goal.range`/`goal.notify`、`ac.confirm`/`ac.request-evidence`、`workflow.confirm`/`workflow.decide`/`workflow.retry`/`workflow.resolve-finding`）受控写白名单与 `legacy-records.js` 台账记录追加。本轮再补旧兼容程序槽位人工核对入口：`workflow.reconcile-program` 加入旧 HTTP 写白名单与 `legacyGoalAction` 白名单，`legacy-runtime` 在运行副本内核对 `unknown` 程序槽位、写不可变决定记录 `program-slot-reconcile` 与 `recordRefs` 索引并返回完整回执；插件路由按鉴权 peer 注入操作者（`peer.id`），请求体 `actor` 忽略，直连兼容代理回退 `local-operator`；`WorkflowStore.reconcileProgramSlot` 抽取共享纯约束 `reconcileProgramSlotInState` 供内嵌与旧兼容共用；覆盖目标/修订/目标快照/槽位状态/程序节点归属守卫、同 `requestId` 幂等与异内容冲突、索引修复、记录先行崩溃恢复、`consumed` 后同一动作键不可重新预留、`released` 重新武装并清除核对标记、节点回 `pending`/台账回 `active` 后 `advance-legacy` 重判，以及重启持久与并发互斥（`legacy-http-write.test.js` 3 项、`shared-constraints.test.js` 双模式 1 项）。本轮修复四个已复现问题：独立迁移目录目标读权限按快照/运行副本生效（插件路由未授权 403/404、坏策略 503、撤权与重启保持）；兼容 Bot 派发/结算与程序槽位复用 `WorkflowStore` 共享纯约束（`agentRuns` 零额度与退出未知保护）；兼容父节点经运行副本 `CoordinationStore` 与 `collaborationHandoffForNode` 门禁；程序槽位人工核对 `consumed` 后拒绝同动作键重新预留（`workflow.program-consumed`）。内嵌/独立双模式正常/异常/重启/幂等回归见 `shared-constraints.test.js`。本轮再补并发兼容推进、Run 归属与统一结算：运行副本写入口加入可重入互斥队列，程序节点调用外部钩子前持久化节点 `running`/意图/`program:<key>` 槽位预留，重启遗留 `reserved` 程序槽位转 `unknown` 并停 `workflow.program-reconcile`；Bot 派发绑定工单并复用共享 Run 归属与结算（`goal/node/ticket/run` 身份、跨工单/目标/节点引用拒绝、worker 预留单次计量、成功/明确失败→`consumed`、未启动→`released`、退出未知→`unknown`、旧执行器异常→`unknown` 不重放），内嵌 `advanceWorkflow` 按台账串行且同规则结算；内嵌/独立 9 项回归见 [内嵌/独立共享约束回归](../lib/live/shared-constraints.test.js)。本轮再补退出未确认门禁：兼容 `legacyNodeOutcome` 接收并校验 Run 退出确认状态，`exitConfirmed=false`/interrupted/unknown/lost 时节点停 `waiting-external`（`run-interrupted`）且后继不推进、不自动重放；推进循环重读等待节点，迟到可信 Run 确认后 `settleAttemptInState` 将 `unknown` 预留安全转 `consumed`（不重复计费、记录 `reconciledFrom:'unknown'`）并恢复成功/后继，重启前后保持等待与幂等，双模式回归 11 项。兼容层仍未覆盖旧 HTTP 运行/发布/关卡/回答/改派、工作流签收/验证导入/程序槽位核对、实例/协同/设置等其余写路由、旧 `roles.json` 岗位/实例并入、独立 HTTP 服务或后端桥；独立模式授权变更入口、真实旧执行器进程与服务重启/真实业务验收仍待验；不代表 A0.1 或独立内核已通过。

### E-USAGE

[预算与派发回归](../lib/live/workflow-run.test.js) · [台账预算](../lib/live/workflow-store.test.js) · [真实未知用量](c1-acceptance-2026-12-11.md) · [后端额度回归](../lib/live/backend-quota.test.js) · [双模式约束](../lib/live/shared-constraints.test.js)。

### E-CHANNEL

[来源/命令](../lib/live/engine.js) · [只读预览 24 项回归](../lib/live/engine-intake-preview.test.js) · [来源绑定回归](../lib/live/engine-goal-channel.test.js) · [群命令生命周期回归](../lib/live/goal-command-lifecycle.test.js) · [面板规格与建单上下文回归](../lib/live/goal-action-context.test.js) · [停止后子工单补偿回归](../lib/live/goal-stop-reconciliation.test.js) · [通知回归](../lib/live/engine-notify.test.js) · [投递台账](../lib/live/outbox.test.js)。

### E-CONFIG

[仓库归一化](../lib/live/repos.js) · [Bot 定义](../lib/live/worker-bot.js) · [配置回归](../lib/live/repos.test.js) · [未知模板拒绝与兼容回归](../lib/live/unknown-workflow-template.test.js)。

### E-BACKEND

[后端资格](../lib/live/backend-capability.test.js) · [冒烟契约](../lib/live/backend-smoke.test.js)。

### E-UI

[驾驶舱](../client/src/cockpit.js) · [待办分项](../lib/live/goals-attention.test.js) · [停滞判定](../lib/live/engine-goals.test.js)。PhaseLanes 的成员分组仍依赖 ticket.bot，需与实际实例、Run 和交接双方联合核对。

历史 [UI-01/UI-02/UI-04 实施记录](plans/ui/implementation.md)：版本绑定人工审阅、持久回执与结果未知核对、完整目标任务、两种分组和宿主主题。隔离 Host 页面样本与布局夹具分开记录，未新增真实业务 UAT 或多成员协同通过。

[现有页面](pages.md) · [渲染回归](../scripts/render-check.mjs) · [真实 C1 走查](c1-acceptance-2026-12-11.md)。

### E-VERIFY

[逐 AC 证据核对](../lib/live/verification.js) · [验证反例](../lib/live/verification.test.js) · [签收与原件](../lib/live/acceptance-signature.test.js) · [工作流复核门禁](../lib/live/workflow-run.test.js)。

### E-DEPLOY

[部署批次绑定](../lib/live/deployment.test.js) · [验证程序](../lib/live/verification.js) · [证据回归](../lib/live/verification.test.js) · [收敛工作流](../lib/live/workflow-run.test.js)。

### E-DESIGN

[产品分期与 A0](product-design.md#80-a0-架构验证前置) · [协同详细设计](orchestration-detailed-design.md)。这是设计依据，不是运行通过证据。

### E-MATCH

[规格匹配](../lib/live/spec-match.js) · [匹配回归](../lib/live/spec-match.test.js) · [目标草案与启动](../lib/live/engine-goals.test.js) · [工作流候选与待办](../lib/live/goals.test.js) · [方法契约](../lib/live/method-contract.test.js)。匹配只产生建议范围，走查需核对实际冻结的 AC。

### E-TEAM

[岗位与实例](../lib/live/roles.js) · [岗位版本、同岗实例、历史映射与交接](../lib/live/roles.test.js) · [目标挂接与策略交集](../lib/live/goal-collab-attach.test.js) · [协同计划与策略回归](../lib/live/coordination.test.js) · [Engine](../lib/live/engine.js) 的 `_classifyCoordinationPlan` 与自动采用逻辑。分类按岗位与拟提交字段差异检查：普通只读自动采用仅允许内容不变的只读任务增减与补充等待关系；改写既有任务说明、给既有任务新增必需产物/必需标记/工作流绑定/岗位版本、移除既有依赖、删除必需任务、新增带必需标记或工作流绑定的只读任务、新增写任务或新岗位均为受保护变更，必须人工采纳。`checkRequiredRevision` 独立拒绝移除必需任务、节点/任务角色绑定与必需产物。策略分类不做自然语言语义裁决，尚不能证明协调者把扩权意图写进任务说明时一定被拦。

### E-SYNC

[工作流执行桥](../lib/live/collab-exec.js) · [节点事件、后继、唤醒与目标停止](../lib/live/collab-goal-sync.test.js) · [协调者输出](../lib/live/coordination-run.js) · [实例执行](../lib/live/executor.js)。目标完成联动协同收口已有覆盖，反向从子协同向父节点交还必需产物仍需验证。

### E-PROBE

核对 [Engine.addCollaborationMessage](../lib/live/engine.js) 和 [CoordinationStore](../lib/live/coordination.js) 的 `addMessage`、`submitConclusion`、`decideConclusion`。发言可带 fromInstanceId、taskId、replyTo、clientId，成员建议的 targetInstanceId 不用于消息收件。不能据此认定两个实例定向互通。

修复前在两个独立临时目录分别调用 CoordinationStore。每次 load、创建协同、提出并采纳单任务计划 r1、把任务更新为 succeeded。以下为存储层实测，未调用真实模型、外部交付或生产 API。

| 追加操作 | 1.8.5 实际结果 | 本分支回归结果 |
| --- | --- | --- |
| addMessage 写入关联此任务的 conflict，保持 open，再提交并接受结论 | 协同 closed，冲突仍 open | 提交被拒；提交后才出现问题时接受也被拒，解决后可正常关闭 |
| 提交 r1 结论，另提并采纳带新任务的 r2，再接受 r1 结论 | 协同 closed，currentPlanRevision 为 2，新任务仍 planned | 接受旧结论被拒，r2 任务全部完成后也不放行旧结论 |

[存储反例](../lib/live/coordination.test.js) · [自动收口](../lib/live/collab-goal-sync.test.js) · [接口](../lib/live/api.test.js) · [面板](../client/src/coordination.js)。三个新增存储反例先失败后通过。当前把未解决的 question 和 conflict 均视作阻断项，answer 不替代显式解决。非阻断观察、备注及结论中的说明性未知项允许交接，未做自由文本语义裁决。停止和废弃任务须有取消理由与影响，变更后旧结论失效。另有后继提前就绪反例先失败后通过。缺说明时阻止计划任务就绪、启动和派单，补齐后取消信息随协同工单传递。修复不重写历史已关闭记录。

### E-START

[启动检查](../lib/live/engine.js) · [统一并发池](../lib/live/concurrency.js) · [并发池专项](../lib/live/concurrency.test.js) · [协同额度与唤醒互斥](../lib/live/coordination.js) · [成员执行反例](../lib/live/executor.test.js) · [迟到结果反例](../lib/live/coordination.test.js) · [程序槽位反例](../lib/live/workflow-run.test.js) · [排队与额度反例](../lib/live/collab-goal-sync.test.js)。新运行复查目标、暂停与协同额度。未读取到协同台账时成员不启动，未启动不记成员调用次数。已用尽额度不应拦截终态报告。统一并发池按系统 `executor.maxConcurrent`（默认 2）与协同 `budget.maxConcurrent` 取更严值，协同与工作流预留配对只计一次，`unknown` 继续占用；执行器准入、工作流节点派发、协同自动派发与自动唤醒均检查。执行器结算携带工单原 `planId`，旧计划迟到结果不能更新当前计划同名任务。协调者结果若在停止/暂停、目标停止、协同关闭或计划换版后到达，只归档为说明（`action: late`）并结束唤醒，不提交计划/结论、不自动验收。执行外部/命令活动的程序节点 `deliver/pr-ready/await-deploy/full-verify` 也占同一池槽位：`kind:'program'` 预留不增加 `agentRuns`、普通结算的 consumed/released 槽位可按规则重新武装，人工核对为 consumed（确认外部动作已发生）后同一动作键不可重新武装（`workflow.program-consumed`，节点停在 `waiting-human`），接管遗留预留转 `unknown` 并继续占用，未知槽位阻止自动重放（`workflow.program-reconcile`）；纯台账/缓存投影不占池。协调者/成员执行结束后按进展纪元累计连续无进展，连续 3 次（可由 `budget.maxNoProgress` 配置）没有计划采纳、任务成功或阻断解决时暂停协同，显式恢复会重置计数。程序节点停在 `program-reconcile` 后，`WorkflowStore.reconcileProgramSlot` 仅允许核对 `unknown` 程序槽位（`consumed` 确认外部动作已发生 / `released` 确认未发生），记录 `programReconciliation`（决定引用、结论、操作者、时间、原因），同一决定引用幂等、另一决定拒绝、`reserved` 须正常结算、过期快照拒绝，并把节点放回 `pending`、台账 `waiting` 回 `active`；核对为 `released` 的槽位重新武装时清除上一轮核对标记，`consumed` 核对后重新预留被拒绝。`workflow.reconcile-program` 由服务端注入操作者，写不可变决定记录 `program-slot-reconcile` 与索引，校验必填原因/结论/`requestId` 幂等与冲突、目标与台账状态；面板「核对程序槽位」弹窗经同一动作提交并展示回执。真实子进程 SIGKILL 强杀持有程序预留的台账进程后，接管把预留转 `unknown` 并继续占池，人工核对 `released` 后才释放占用的回归见 [工作流台账测试](../lib/live/workflow-store.test.js)，动作与投影回归见 [engine-goals 测试](../lib/live/engine-goals.test.js)。内嵌与独立兼容路径共用 `WorkflowStore` 的意图/尝试/程序槽位纯约束（`planIntentionInState`/`reserveAttemptInState`/`settleAttemptInState`/`reserveProgramSlotInState`/`settleProgramSlotInState`），兼容派发遵守 `agentRuns` 上限与退出未知保护，已由 `shared-constraints.test.js` 双模式回归覆盖；内嵌 `advanceWorkflow` 按台账串行队列、兼容 `advanceLegacy` 按运行副本可重入互斥队列串行，执行前持久化程序预留，并发不重复执行，结算按成功/失败/未启动/退出未知共享规则（见 `shared-constraints.test.js`）；当前为单进程内串行准入 + SQLite 单控制者锁，跨进程长期服务、真实 Host 停止/重启组合与外部副作用唯一性待验；本轮补退出未确认门禁：共享 `runExitUnconfirmed` 使已关闭且报告完整的工单在 Run `exitConfirmed=false`（或 interrupted/unknown/lost）时不判定节点成功与后继推进，节点停 `waiting-external`（`run-interrupted`）保留预算占用，迟到可信确认后 `unknown`→`consumed` 单次结算并安全恢复（内嵌/独立 11 项回归）；争用测试见 [E-RESERVE](#e-reserve)。

### E-CONTROL

[本机控制说明](plans/a0/storage-slice.md) · [入口](../scripts/kernel-control.mjs) · [控制器](../lib/orchestration/service.js) · [策略与预算](../lib/orchestration/policy.js) · [产物登记](../lib/orchestration/artifacts.js) · [旧领域兼容](../lib/orchestration/legacy-compat.js) · [旧领域运行时](../lib/orchestration/legacy-runtime.js) · [旧目标轮次](../lib/orchestration/legacy-goals.js) · [旧程序节点](../lib/orchestration/legacy-program.js) · [旧台账记录](../lib/orchestration/legacy-records.js) · [旧 HTTP 兼容代理](../lib/orchestration/legacy-http.js) · [进程测试](../lib/live/orchestration-control.test.js) · [旧领域兼容回归](../lib/live/legacy-compat.test.js) · [旧领域运行时回归](../lib/live/legacy-runtime.test.js) · [旧程序节点回归](../lib/live/legacy-program.test.js) · [旧 HTTP 写代理回归](../lib/live/legacy-http-write.test.js) · [内嵌/独立共享约束回归](../lib/live/shared-constraints.test.js)。临时独立目录真实执行 check-panel（Node v24.22.2）、codex-version（项目解析到 0.179.0-alpha.5.1），新进程 show 返回原请求与 epoch。续片新增受信配置 `configure`（允许任务、次数预算与 Token 统计、Codex 版本固定、幂等与冲突拒绝）、`status` 预算摘要、`artifact` 摘要读取；预算按运行行持久预留与结算，未上报用量仅标记统计缺失，未知退出阻止新模型运行，旧 ownerEpoch 遗留预留转 unknown；产物原子写入 `artifacts/<sha256>.json` 并在完成回执登记，读取校验路径、字节数、摘要与规范 JSON。测试覆盖限定任务、运行次数用尽/退出未知、版本不匹配前置拒绝、产物篡改反例和 schema 3 升级。续片新增 `preview-legacy`/`migrate-legacy`/`verify-migration`/`rollback-migration` 与 `status.migration`：预览阻塞不创建目标目录，迁移前核对目标空闲与源/目标不重叠，回滚门槛与快照校验见 [E-KERNEL](#e-kernel) 与 [旧状态迁移回归](../lib/live/legacy-migration.test.js)。续片新增 `legacy-state`/`map-legacy-roles`/`legacy-roles`/`legacy-ticket`/`legacy-actions`/`reconcile-legacy` 与旧 HTTP 兼容代理：迁移后只读投影、旧 Bot 岗位快照、确定性旧工单动作先查后发/幂等/冲突/按快照恢复对账、旧 epoch 计划接管转 unknown 与不盲重试、兼容事实阻止回滚；代理只读回答旧 `engine/*` 查询，写调用 409 拒绝，每次代理请求短时取控制权（并发 `KERNEL_BUSY` 503），未迁移 409。续片新增 `advance-legacy`/`legacy-settle` 并让 `legacy-ticket` 默认走内核旧执行器：运行副本一次性装配与来源标记、默认确定性旧工单派发/先查后采用、旧工作流状态机对账/派发/预算/暂停/人工与程序节点等待/台账与目标完成、旧执行器结果回写（终态幂等/冲突）、服务层注入执行器连续推进；CLI 无回调一次只派发到 `queued` 工单。续片 `advance-legacy` 同时推进非工作流旧目标轮次（已结算工单推进轮次、轮次/每轮工单上限阻塞与放宽、验收与失败 issue/代码缺陷降级/`fixing`、显式 `acIds` 通过 AC、阶段与条件/`done`、排队目标提升），旧 HTTP 代理新增 `POST engine/ticket`/`ticket/:id/accept`/`ticket/:id/dismiss` 受控写白名单（幂等/冲突/前置条件）且其余旧写 409 `KERNEL_COMPAT_WRITE_UNSUPPORTED`，插件路由把请求体透传给写代理。续片程序节点接入内核执行器（`gates`/`validate-acs`/`verify-acs`/`merge-findings`/`deliver`/`pr-ready`/`await-deploy` 真实核对候选、验证记录与证据工件、findings 与部署身份，`full-verify`/`final-check` 走注入钩子），旧 HTTP 代理新增 `ticket/:id/stop` 与 `goal/:id/action`（stop/resume/close/cancel/ac.confirm）受控写白名单与插件路由透传。续片内建执行 `full-verify`/`final-check`（部署身份/批次核对、`workflow.fullVerify` 真实命令与证据工件、验证记录追加、定向复验报告与人工处理原件核对、部署/复验后新证据与 findings 收口），旧 HTTP 新增 `ticket/:id/automation` 与目标 `range`/`notify`/`ac.request-evidence`/`workflow.confirm`/`workflow.decide`/`workflow.retry`/`workflow.resolve-finding` 及工作流人工 `ac.confirm` 记录。本轮再补运行副本写入口互斥、程序节点执行前持久化与重启恢复（遗留 `reserved` 程序槽位转 `unknown` 停 `workflow.program-reconcile`）、Bot 工单身份绑定与 Run 归属校验、成功/失败/未启动/退出未知统一结算与异常不重放。本轮另补退出未确认 Run 的节点成功门禁、后继阻断、预算 `unknown` 保留与迟到确认安全恢复（内嵌 `nodeOutcomeOf`/step 1.1 与兼容 `legacyNodeOutcome`/推进循环统一，见 [内嵌/独立共享约束回归](../lib/live/shared-constraints.test.js)）。本轮再补旧兼容程序槽位人工核对入口：`workflow.reconcile-program` 受控旧写路由与 `legacyGoalAction` 白名单接入，从运行副本核对 `unknown` 程序槽位，写不可变决定记录（结论、原因、操作者、槽位快照、契约修订/目标）与 `recordRefs` 索引，服务端 peer 注入操作者并忽略请求体 `actor`，同 `requestId` 幂等/异内容冲突、索引修复与记录先行崩溃恢复、`consumed` 后禁止重预留、`released` 重新武装并清除核对标记、节点回 `pending`/台账回 `active` 后由 `advance-legacy` 重判均有回归（`legacy-http-write.test.js` 与 `shared-constraints.test.js` 双模式）；共享纯约束 `reconcileProgramSlotInState` 由内嵌与旧兼容共用。未确认 worker 退出人工核对入口、真实业务后端/产物、长期服务、服务重启与旧 HTTP 其余写路由仍待验。

### E-CANCEL

[权限](../lib/live/goal-access.js) · [HTTP 反例](../lib/live/api.test.js) · [计划与在飞检查](../lib/live/coordination.test.js)。只认 Host 认证的 Peer，按目标重读授权。缺许可、伪造身份、撤权后改写、过期版本、硬节点和在飞实例均拒绝。系统停止报告不构成批准。修订不能删除必需任务或产物，新计划必须重新批准。真实多成员签核和父节点接力待验。

### E-HANDOFF

[父节点交接](../lib/live/collab-handoff.js) · [协同台账](../lib/live/coordination.js) · [工作流交接门禁](../lib/live/workflow-run.js) · [协同事件桥](../lib/live/collab-exec.js) · [交接安全反例](../lib/live/collab-handoff.test.js) · [协同交接回归](../lib/live/collab-goal-sync.test.js) · [交付校验回归](../lib/live/coordination.test.js) · [内嵌/独立共享约束回归](../lib/live/shared-constraints.test.js)。结论包新增 `deliverables`（**必须带 taskId**、产物名与证据引用，证据引用须在 `evidenceRefs` 中）与 `problems/options/acIds/risks/steps` 字段；提交与接受均校验 succeeded 任务的必需产物，取消/作废任务以已记录的取消说明代替。必需产物严格绑定任务，同名产物不能跨任务复用；证据必须属于该任务：`ticket:<该任务工单>` 或任务名下登记的 `artifact:<stateDir/artifacts 相对路径>`，后者核对路径、非符号链接、非空原件，并禁止同一证据跨任务复用。`collaboration.parent` 绑定须指向该目标工作流节点且角色以工作流权威 `taskRole` 为准（引擎创建时拒绝未知节点/角色不一致，`collab-handoff` 再以节点角色校验并阻断请求覆盖）；协同台账读取异常/损坏返回 `workflow.collab-handoff-unreadable` 并阻止父节点推进，不再默认放行。绑定的调查/设计父节点在结论验收前停在 `waiting-external`，验收后接收交接记录与摘要工件并继续后继节点。覆盖缺失 taskId、跨任务同名产物、伪造/越权/缺失证据原件、父节点角色伪造、台账读取异常、父节点字段缺失、直接交付被拒与正常接力。独立内核兼容路径现复用同一 `collaborationHandoffForNode` 与运行副本 `CoordinationStore`：父节点在子协同验收前停在 `waiting-external`，台账缺失/损坏/读取异常阻断，验收后输出 `collaborationHandoff`，重启后重试不重复执行；内嵌/独立双模式回归覆盖等待、验收、损坏、重启与幂等。真实多成员、真实子协同与人工契约决定仍待验收。

### E-RESERVE

[协同台账](../lib/live/coordination.js) · [执行器](../lib/live/executor.js) · [竞争与重载](../lib/live/coordination.test.js) · [工作流目标竞争](../lib/live/workflow-store.test.js) · [程序槽位专项](../lib/live/workflow-store.test.js)。单 Host 内按台账串行持久预留，最后一个运行名额只启动一次后端。确认未启动释放，未知退出保留占用。旧 Token 上限不再互斥，未报告用量不阻塞。迟到确认须绑定原运行并明确退出，累计上报 30 后补报 45 只增加 15。程序节点槽位（`kind:'program'`）计入同一并发占用但不占 `agentRuns` 预算；普通结算的 consumed/released 可重新武装，人工核对为 `consumed`（确认外部动作已发生）后同一动作键不得重新预留，人工核对为 `released` 才可重新武装；未知状态保持占用。Host 加载时 `CoordinationStore.reconcileReservedRuns` 把遗留 `reserved` 转 `unknown`，`WorkflowStore.claim` 把中断的 `collaboration:` 与遗留程序预留转 `unknown`，均保持占用；相关回归见 [并发池专项](../lib/live/concurrency.test.js)、协同与工作流台账测试。真实子进程 SIGKILL 强杀预留程序槽位的持有者后，接管把槽位转 `unknown` 保持占池，人工核对 `released` 后才释放（含节点放回 `pending`），见 [工作流台账测试](../lib/live/workflow-store.test.js)。多进程接管、真实 Host 停止/重启组合与外部副作用唯一性待验。内嵌与独立兼容路径共用同一程序槽位约束并在 consumed 核对后拒绝重复预留，覆盖正常、异常、重启和幂等场景的回归见 [内嵌/独立共享约束回归](../lib/live/shared-constraints.test.js)。本轮补共享 Run 归属/结算规则：`reserveAttemptInState`/`settleAttemptInState` 绑定并校验 `goal/node/ticket/run` 身份，跨工单/目标/节点引用拒绝（`owner-mismatch`），worker 预留单次计量（同 Run 修复轮独立预留除外），确认未启动 `released`、退出未知 `unknown`、成功/明确失败 `consumed`（缺失用量 `usageReported:false`，不阻塞）；旧兼容运行副本写入口互斥，程序节点执行前持久化预留，重启遗留 `reserved` 转 `unknown` 停 `workflow.program-reconcile` 不重放，旧执行器异常记 `unknown` 且不重试；双模式并发/Run 归属/四类结算/异常重启回归见 [内嵌/独立共享约束回归](../lib/live/shared-constraints.test.js)。本轮补退出确认约束：`runExitUnconfirmed` 识别顶层/worker `exitConfirmed=false` 与 interrupted/unknown/lost；退出未确认时节点不得成功、后继不得推进、不自动重放，预算由 `reserved` 结算为 `unknown` 保留占用；可信迟到确认后 `settleAttemptInState` 仅将 `unknown` 安全转 `consumed`（`reconciledFrom:'unknown'`，已计用量不重计、首次用量单次补计），重新阅读等待节点恢复推进；双模式正常完成/退出未知/迟到确认/重启/幂等回归见同一测试文件。

### E-RESUME

[模型入口](../lib/orchestration/model-probe.js) · [控制专项](../lib/live/orchestration-control.test.js)覆盖真实子进程夹具、仅预留、退出不明、重复恢复、重启回读、受信配置、退出未知保护、版本不匹配和产物校验。另在独立临时目录由 Codex 执行真实 CLI 冒烟。沙箱内首次未取得模型事件，改用获准的本机 Codex 0.179.0-alpha.5.1。2026-12-18 UTC 04:49:35，p0-2 在首个输出后收到 SIGTERM，claim 3 记录 cancelled、确认退出，用量未知。后继 `resume-fb85d8cad80e44b86d56941dfb0a78288504e15867f2c2575c71af92651311fd` 的 claim 5 在 04:49:41 成功，答案 42，报告 11,855 token。再次恢复返回同一回执，临时解包后的 CLI 也能读回两笔原始记录。只证明固定任务以新 Run 重做，未恢复原模型上下文，不代表业务 UAT、真实业务产物或完整 A0 验收。

## 剩余开发计划

下表为建议顺序，编号省略 AC-ORCH 前缀。每条 AC 归入一个主任务，跨任务的依赖和验收仍适用。P0 的现有路径修复与独立服务基础可并行。P1 的内嵌实现可先测试，独立模式投放须通过 A0。

| 优先级及任务 | 主责 AC | 开发内容与完成标志 |
| --- | --- | --- |
| P0 协同收口与版本 | 003、005、012、014、018、019、020、021、047 | 验证必需任务授权后的真实父节点交接。阻断反证、过期计划、越权与缺件拒绝，合法取消带影响，当前候选独立复核后可正常接力 |
| P0 停止与执行许可 | 010、023、025、026、027、028、029、046、054 | 补真实后端额度耗尽与恢复、跨台账核对和无进展停车验收。注入崩溃、撤权、未知退出与丢回执，保证单次副作用和占用不丢 |
| P0 A0-A 独立运行 | 031、039、040、042、043、044 | 将固定模型任务扩展到受信配置、真实业务产物和预算，再做兼容入口和单写者迁移（快照迁移、旧领域兼容、内核运行副本与旧工作流状态机推进/结果回写、非工作流旧目标轮次推进、程序节点真实执行、`full-verify`/`final-check` 内建执行与受控旧 HTTP 写代理已有自动化）。补旧 HTTP 其余写路由（运行/发布/关卡/回答/改派、工作流签收/验证导入/实例/协同/设置等）、旧岗位/实例并入；实测重载、宿主退出、旧进程拒写与回滚，双后端退出联验依赖 A0-B |
| P1 A0-B 与成员协作 | 006、007、008、009、011、013、041、053、055、056 | 基于 A0-A 接通 DSH 与 CLI 身份、工具及任务包。完成定向问答、反证分派、互等诊断、协调者替换和同岗实例多 Run 接手 |
| P1 计划与岗位 | 004、037、045、057、058、059 | 冻结配置与岗位版本，补观察提示、修订差异、筹备额度和回滚。默认观察与明确授权两条路径均用真实成员验证 |
| P1 A0-C 与异步决定 | 022、035、036、048、050、051、052 | 用统一请求身份接通群回复和面板，按影响与等待时间组织待办。真实授权群演练未绑定、跨群、旧码、重复、发送未知和双入口竞争 |
| P1 C1 联合验收 | 001、002、015、024、030、032、034、038、049 | 先复验单人固定路径，再在前述条件满足后用同一缺陷贯通改计划、执行、复核、交付。UI-01–05 留存决定、交接、断连、配置与历史快照，覆盖键盘、390px、双主题、双语和减少动效 |
| P2 C2 受控并行 | 016、017 | 达到试点条件后记录串行基线与授权，验证隔离重建、组合失败、新整合候选独立复验及净收益 |
| P3 C3 部署取证 | 033 | 获准真实 UAT 环境中执行 ADE-07/08，保留批次、断言、复发分类、换版重验与人工签收，联验 019、024、034 |

034 按产品 §9.1 的首轮条件记录测试机和原始分布。100 个目标中 10 个活动，每协同最多 4 成员、12 动态任务、40 条主动消息，同时执行最多 2 位。状态和详情读取、停止受理的 p95 分别要求不超过 1 秒，实际退出耗时单列。上述指标尚未实测。
