# AC-ORCH 开发与验收进度

2026-12-21 按 [系统需求 §10](system-requirements.md)、[产品设计](product-design.md)、[详细设计](orchestration-detailed-design.md) 和 [UI 规格](ui-redesign.md) 复核。D-08/D-09 已通过 `fix/goal-no-spec-workflow`（develop `441d9f5`，1.8.8）交付；本轮 D-12–D-17 与 P0-3 在交付分支 `fix/g000094-execution-chain`（PR #325）基于 develop `45c347c`（1.8.8-2 后）继续；此前基线为 develop `6f8b9d1`（1.8.7 回并，与 main `8c641fd` 文件一致）。[剩余开发计划](#剩余开发计划) 列出优先级。

## 当前汇总

实现：已有实现 25；部分实现 32；尚未实现 2。
验证：首交通过 8；自动化已验 32；待真实验收 17；待验 2。

- P0-1 已取消执行桥的 Token 准入。新任务包使用运行预留号，接手按原预留与 Run 去重。历史包先核验原摘要，旧上限、用量缺失或迟到不阻塞接手。后端明确报告额度耗尽时仍暂停该后端自动调用。身份、权限、版本、运行次数、并发和退出未知保护继续生效。
- P0-2 已逐条核对场景、代码、测试和剩余证据。017 已有整合候选及独立复验。041 执行桥已接线，仍缺真实的跨后端协作记录。039、040 的常驻调度与宿主退出场景尚未闭环。044 仅就受控 CLI 任务判定，不能据此推断 039、040 通过。
- 006、009、014、016、020、022、045、051、052、057 等已有实际机制。032 仍缺同一真实缺陷中交流改变分工并完成交付的完整材料。历史台账的数量变化包括重分类，不能当作新增交付数。

## 判定口径

- 实现与验收分开。已有实现指该场景的关键路径有代码和对应断言。部分实现指子路径已接通，跨入口、异常或业务闭环仍有缺口。尚未实现指核心流程缺失，即使有底层组件也不计入。
- 每行列最需要关注的证据状态。首交通过仅指 [C1 历史样本](#e-c1) 的对应子路径。自动化已验仅覆盖链接中的断言。待真实验收表示已有部分自动化，仍优先需要真实场景。待验表示核心流程待建。旧样本中的权限、候选、停止记录不能替代新版协同验收。没有把 59 条折算成整体通过率。
- 依据仓库测试、实现和现有证据复核。本轮未操作 Desktop、真实消息群、模型账号或 UAT。原 G-000002 仅作历史回查。新试点须另记目标、契约与计划修订、实例、工单、Run、候选、决定人及回执。

## 2026-12-21 D-10/D-11 与 P0-3 现场

- G-000093 群聊需求误绑现有规格，D-10 已补自动匹配与显式范围反例。G-000094 经面板创建，真实进入目标专属工作流，派发前岗位守卫误拦截，未启动 Agent。
- D-11 已补 7 类 Agent 节点的守卫回归，并验证需求节点不会因采纳自身输出而重新派发。用 G-000094 状态副本、模拟 Worker 与模拟确认验证了从原工单到设计派单的恢复路径。Desktop 保留原现场，未确认、未执行、未改派。
- **P0-3 待真实验收**。恢复后继续采集真实协作、证据改变计划、合法取消、父节点交接、冻结候选、独立复核和交付记录。本轮不变更 59 条 AC 的验收结论。

## 2026-12-21 D-12–D-17：G-000094 完整执行链与自动协同

- **G-000094 退出确认与预留核对**。已补存量重启反例。未确认退出时拒绝释放及计入消耗，未知预留核对前拒绝节点重试、改派及工单重跑。隔离副本按顺序确认、释放后自动再派发，完成至模拟发布入口。真实 Desktop 未恢复，P0-3 仍待真实交付验收。


- **D-12 岗位实例绑定**：自动 Bot 节点派发前解析显式实例（先按 id 查实例详情，不因默认角色不同误拒显式指派）；无绑定且未显式配置仓库 Bot 时按目标+节点+岗位 id@版本幂等创建/激活实例并写回节点与工单；无权限/岗位缺失停在 waiting-external，不伪造实例、不放宽守卫。显式仓库 Bot 行为保留。
- **D-13 派发失败收口**：执行器 try 提前覆盖 Run 初始化、执行桥持久化、现场归属与 Worker/闸门；真实执行器已持久化 Run 后现场归属/执行桥失败统一收口 Run failed、Ticket failed/`dispatch_failed`、清理 `autoRetry`/`stopRequested`，保留现场 finally 的 release/markUnknown 与预算/意图结算，工作流释放预留并落节点 `retry:false` 与 `workflow.node-dispatch-failed` 双语原因，禁止静默重试或错误重派。未知退出保护：存在 Worker Session、执行证据或退出未确认（`exitConfirmed=false`/`unknown`/`lost`/不可恢复中断）时，即使 `dryRun=true`、`ticket.runId` 为空且 queued 停止也保留 `unknown` 占用；重试/自动派发扫描 Operations+state 全部历史 Run，须 `ticket.links.runChecks[runId]` 确认原退出后才允许新 Run；`acknowledgeInterruptedRun` 支持按 `run.ticketId` 核对；明确 `exitConfirmed=true` 的历史已结算 Run 不误判。**完整 Run 台账优先**：`state.runs`/`doc.runs` 是 `summarizeRun` 精简索引（丢掉 `interruption`、steps、trace、worker 细节），不能用来判断退出或续写；`Operations` 完整台账经 `mergeRunLedgers` 覆盖同 id 索引行并保留 legacy index-only 行。现场归属观察、自动重试/额度恢复、工作流节点结算、`publishHeld`/`publishTicket`/`resumeInterruptedTicket`、集成绑定与执行器历史扫描均以完整台账为准；精简索引缺 `canResume=false` 或 `ticket.runId` 为空时仍拒绝接管，直到 `runChecks` 确认退出。
- **D-14/D-15 候选绑定**：自动绑定带确定性 requestId 与 expectedRevision/expectedTarget；请求键同内容幂等、异内容冲突、过期期望零写入；绑定冻结候选不递增 contractRevision、不重开已完成节点，实施闸门记录同一运行证据后推进交付。
- **D-16 岗位守卫**：派发指令仅取节点当前 instructions/prompt/note/task.description，不带历史 summary；完整简报、追加指令、交付类型与岗位版本校验不变，只读/写权限边界不降级。
- **D-17 面板入口**：驾驶舱新增契约范围确认、冻结候选绑定（显示被测版本、不等同验收通过）、验证证据导入与版本绑定提示；中英文文案补齐并重建客户端产物。仅隔离渲染/API 验证，未做真实 Desktop 点击验收。
- **P0-3 自动协同**：修复带冻结候选的 workflow-held 工单被判未推进导致协同 park/退化为 Bot 串行；保留显式 nodeBots/stageBots 并优先协同管理器绑定；协调者提示词注入绑定任务/岗位实例/交付物；执行器在成员运行终态幂等回写协同证据。隔离 E2E 验证 4 个任务各有不同实例、4 次成员运行 progressed=true/staleRuns=0/parked=false，review 独立通过后绑定候选并交付 PR。
- **验证范围/限制**：仓库门禁 `npm run gates` 全 15 项通过（278.6 秒；Host 全量 2608/2608、release 12/12、render 通过且 1 项 UAT 归属夹具跳过、parity 155 blocks/0 missing、states/routes/docs/method checks 通过，architecture 未配置跳过）；E2E 3/3 使用真实 Engine、岗位归属管理器/RoleStore、执行桥、WorkflowStore、真实临时 Git 仓库与 bare 远端（新目标、存量恢复、真实执行器 Run 后归属失败重启不重派）；仅用 fakeWorker 生成模型报告、fakeGitLab 模拟平台 API，未启动真实 DSH Worker 进程、未连真实 GitLab/外部模型/群、未操作 Desktop/真实 G-000094 现场。新增真实执行器 Run 持久化后 site claim 失败、dryRun 占位含 Worker Session/证据/退出未确认拒绝重试、真实 Worker 未确认退出+Legacy 空 runId/queued stop 拒绝重试与核对后放行、重启恢复反例；新增精简索引丢 `interruption` 时完整台账仍保留 `unknown` 占用、重启前后自动 tick 与显式 `executeTicket` 均不重派/不新建 Run/Ticket/Ticket.runId 的 E2E 反例。只读核查 G-000094 真实现场本轮仅一张 queued 工单且无 Run；Desktop 实际为 1.8.8-2，`dsh-superagent-panel` 仓库 workflow 开启但 coordination 缺省关闭（`nodeBots` 仅 review-code），`ml-ebs` 也关闭协同，而 E2E 夹具显式开启协同 autoStart/autoRun/autoDispatch/autoWake 与两个 Bot，二者差异已记入 `handoff.md`；本轮不改 Desktop 配置。P0-3 仍保持「待真实验收」，本轮不变更 59 条 AC 结论；G-000094 恢复方法（以完整 Operations 台账确认退出证据，先确认退出/`runChecks`，再 `workflow.reconcile-run` 带快照释放 unknown 槽，再 `workflow.retry`/协同/PR）见 `handoff.md` 与 `../pending-defects-2026-12-21.md`。

## 2026-12-21 D-08/D-09：无规格范围交付型目标

- **D-08 根因/修复**：`goals.acsOf` 对空 `specs.acIds` 回退 `scopeAcs(probe, scope)`，空 scope 得到全仓库 214 条 AC，进而让 `project()` 的人工待确认、UC 条件、进度与 `specs.acCount/scopeAcCount` 全部失真。现在 goal-local 只读目标自身 `specs.acs`；存量无范围交付目标 `acsOf` 返回 `[]`，投影 `specs.acCount/scopeAcCount=0`、无人工 AC 提醒、完成条件保持合并+部署；显式范围与 loop 空范围的既有语义保留。
- **D-09 根因/修复**：`goals.open` 与 `engine.goalDraft` 将 `deliveryNoScope` 排除在 `workflowEnabled` 外，且没有目标专属 AC 的生成/校验/确认路径。现在仓库启用工作流且 AC 表可用时，无范围交付目标创建 goal-local 工作流目标（模板选择含 `draft-requirements` 的模板，显式范围仍按仓库模板）；`draft-requirements` 生成并校验 `acceptanceCriteria`（1–20 条、唯一 ID、场景/动作/预期/证据类型、`acIds`/`verification` 覆盖），通过后原子写入 `goal.specs`、`doneWhen` 与工作流契约并冻结工件，随后进入确认、设计、开发、复核、验证、交付。目标专属契约确认/自主确认不依赖仓库 probe，`workflowSpecDrift` 跳过仓库表；无可用 AC 表或规格损坏保留 bootstrap 自举路径。
- **存量兼容**：G-000092 等旧目标无 `goalLocal`/`workflowRef`，不自动迁移、不补全表 AC、不自动进入工作流，只修正展示和统计；新目标才享有 goal-local 流程。
- **界面**：新建目标卡片与 SpecBar 对 goal-local 显示目标专属 AC 待生成/实际条数，旧交付目标无全表泄漏；客户端已重建。
- **回归覆盖**：`lib/live/goals.test.js`（存量无范围、仓库后来启 workflow、显式范围反例、loop 空范围反例、goal-local 生成/确认）、`lib/live/engine-goals.test.js`（新建卡片/投影/开启文案）、`lib/live/workflow-run.test.js`（目标专属提示词、AC JSON 非法/缺失/覆盖反例、草稿解析）；界面由 `scripts/render-check.mjs` 覆盖。

## 本轮验证

本机 macOS arm64，Node 24.22.2。以 `node scripts/load-replay.mjs --load` 默认夹具测得状态读取 p95 为 1.76 ms（30 次）、详情读取 0.17 ms（30 次）、停止受理 10.62 ms（10 次）。`--suite` 的重放、故障、访问和后端差异四组均通过。模拟退出耗时不能推断真实进程退出性能。

Host 全量回归 2601/2601 通过（0 失败，约 161.6 秒），发布工具 12/12；`lib/live/workflow-e2e.test.js` 2/2 通过（真实 Engine/岗位归属/执行桥/工作流台账/临时 Git 仓库与 bare 远端，仅替换 Worker 模型报告与 GitLab 平台 API）。渲染 934 项通过、1 项 UAT 结果归属检查因夹具未启用 UAT 而跳过。`node --check index.js`、`build-client --check`（36 modules, 1783482 bytes）、`check-keys`（2502 literal keys / 1651 shared / 3507 page-local / 924 Host reason codes）、`types`、`check:js`、`check-method`（spec/trace/docs ok，architecture 未配置跳过）均通过。既有执行桥与交接包专项属于 Host 测试子集。

## 59 条状态

| AC | 要验证的场景 | 实现状态 | 验证状态 | 已确认范围 | 证据 | 剩余完成条件 |
| --- | --- | --- | --- | --- | --- | --- |
| AC-ORCH-001 | 启动一个明确修改目标 | 部分实现 | 首交通过 | 草案匹配规格、冻结范围和终点，未知模板拒开 | [回归](../lib/live/spec-match.test.js)、[E-C1](#e-c1)、[E-CORE](#e-core)、[E-MATCH](#e-match) | 逐项走查允许动作、运行次数、输入版本和协同方式，缺授权不得启动 |
| AC-ORCH-002 | 简单任务选择单 Agent 或固定接力 | 已有实现 | 首交通过 | 单人和固定接力可独立选择，验证节点保留 | [回归](../lib/live/workflow.test.js)、[E-C1](#e-c1)、[E-CORE](#e-core)、[E-TEAM](#e-team) | 用简单需求回放两种模式，核对选择理由与复核人 |
| AC-ORCH-003 | 调查节点进入协同后请求直接交付 | 部分实现 | 自动化已验 | 父节点核对结论、任务所属产物和调查或设计交接字段 | [回归](../lib/live/collab-handoff.test.js)、[E-CORE](#e-core)、[E-SYNC](#e-sync)、[E-HANDOFF](#e-handoff) | 真实缺件拒绝后补齐，确认只推进一次且后继验证未跳过 |
| AC-ORCH-004 | 两位调查者因新证据修改计划 | 部分实现 | 待真实验收 | 计划修订保留旧版，观察与普通只读自动采纳分开 | [回归](../lib/live/coordination.test.js)、[E-COORD](#e-coord)、[E-TEAM](#e-team) | 两位调查者提供新证据，实测先审后派和授权自动采纳的分工变化 |
| AC-ORCH-005 | Agent 提议扩大范围或删除必需检查 | 已有实现 | 自动化已验 | 扩大范围、改变验收、移除必需项和伪装只读均有反例 | [回归](../lib/live/coordination.test.js)、[E-TEAM](#e-team)、[E-ACCESS](#e-access)、[E-CANCEL](#e-cancel) | 在真实计划复核普通子任务可排、受保护修改不自动生效 |
| AC-ORCH-006 | 计划含依赖环或两个任务互相等待 | 已有实现 | 自动化已验 | 依赖环与回应互等可定位，解除、改派和失败重放有保护 | [回归](../lib/live/wait-cycle.test.js)、[E-COORD](#e-coord)、[E-SYNC](#e-sync) | 复测长环跨重启后只唤醒一次，保留处理人及依赖变化 |
| AC-ORCH-007 | 指定调查者不可用或独立复核者缺失 | 部分实现 | 自动化已验 | 指派受岗位、实例、只读范围与改派判定约束 | [回归](../lib/live/role-guard.test.js)、[E-TEAM](#e-team)、[E-BACKEND](#e-backend)、[E-VERIFY](#e-verify) | 真实缺员及独立复核缺位时验证等待原因和替代身份 |
| AC-ORCH-008 | 前端调查者定向询问后端字段含义 | 部分实现 | 待真实验收 | 同协同定向投递携带版本、来源、证据与接收者回执 | [回归](../lib/live/coordination.test.js)、[E-COORD](#e-coord)、[E-PROBE](#e-probe) | 真实成员直接提问和回应，记录如何改变调查 |
| AC-ORCH-009 | 同一消息重投、回应乱序或投递失败后恢复 | 已有实现 | 自动化已验 | 按接收者区分状态，支持乱序补读、重复去重和失败重试 | [回归](../lib/live/coordination.test.js)、[E-COORD](#e-coord)、[E-CHANNEL](#e-channel) | 跨重启复验重复回应不创建第二项任务或决定 |
| AC-ORCH-010 | 无关目标读取消息，或消息正文要求扩大工具权限 | 部分实现 | 首交通过 | 目标授权、成员关系、认证来源及跨 Peer 冒用均有检查 | [回归](../lib/live/cross-backend-bridge-wiring.test.js)、[E-C1](#e-c1)、[E-ACCESS](#e-access)、[E-PROBE](#e-probe) | 以两个真实目标复验广播隔离和正文诱导扩大权限 |
| AC-ORCH-011 | 一个 Agent 提出假设，另一个提供反证 | 部分实现 | 待真实验收 | 假设与反证分别保留来源和原件版本，报告绑定认证身份 | [回归](../lib/live/evidence-claims.test.js)、[E-COORD](#e-coord)、[E-VERIFY](#e-verify) | 真实双方认领验证责任，展示证据如何改变结论 |
| AC-ORCH-012 | 多个 Agent 同意一个缺少实验支持的结论 | 已有实现 | 自动化已验 | 无实验支持的共识不能作通过证据，读结论时复查台账 | [回归](../lib/live/evidence-claims.test.js)、[E-VERIFY](#e-verify)、[E-COORD](#e-coord) | 用真实行为 AC 记录区分假设的实验及独立结果 |
| AC-ORCH-013 | 协同成员退出，换一个新 Run 接手 | 部分实现 | 待真实验收 | 持久包保存任务、版本、证据和未决项，接手有回执 | [回归](../lib/live/handoff-package.test.js)、[E-C1](#e-c1)、[E-RUN](#e-run)、[E-TEAM](#e-team)、[E-BRIDGE](#e-bridge) | 关闭原会话后由新实例仅凭材料续作，核对未知外部动作 |
| AC-ORCH-014 | 候选 A 的回应与通过记录在 B 生效后到达 | 已有实现 | 自动化已验 | 换版使旧批准、回应、验证及引用失效，旧决定归档并提示 | [回归](../lib/live/stale-decision.test.js)、[E-C1](#e-c1)、[E-CANDIDATE](#e-candidate)、[E-MATCH](#e-match)、[E-UI](#e-ui) | 在真实换版后抽查受影响任务收到通知且旧证据仅可追溯 |
| AC-ORCH-015 | 长调查产生大量消息和截断摘要 | 已有实现 | 自动化已验 | 长消息归档分页回读，原件缺失或摘要不符会拒绝验收 | [回归](../lib/live/message-archive.test.js)、[E-C1](#e-c1)、[E-CANDIDATE](#e-candidate)、[E-UI](#e-ui) | 在规模场景从摘要追到原文，走查用户与 Agent 两条入口 |
| AC-ORCH-016 | 两位只读调查者并行，两个写任务争用同一现场 | 已有实现 | 自动化已验 | 只读并行、写现场归属与排队晋升已有冲突及恢复测试 | [回归](../lib/live/site-ownership.test.js)、[E-RUN](#e-run)、[E-SYNC](#e-sync)、[E-INTEGRATE](#e-integrate) | 真实并行读写并强杀持有者，核对隔离、恢复和串行基线 |
| AC-ORCH-017 | 两个独立变更整合后原有检查均绿 | 已有实现 | 自动化已验 | 生成独立整合候选，核对子候选、基线、全量复验与交付前有效性 | [回归](../lib/live/candidate-integration.test.js)、[E-INTEGRATE](#e-integrate) | 真实双分支分别通过但组合失败时拒交，再以新候选全量复验 |
| AC-ORCH-018 | 复核报告有正文但否决、缺结论或改动了候选 | 已有实现 | 自动化已验 | 复核否决、缺项或交付不符阻止向后推进 | [回归](../lib/live/workflow-run.test.js)、[E-VERIFY](#e-verify)、[E-CANDIDATE](#e-candidate) | 对当前候选重放否决、缺结论和仅报告三类反例 |
| AC-ORCH-019 | 工单验收通过，但部分 AC 无证据、证据缺失或环境不符 | 已有实现 | 自动化已验 | 按 AC 绑定证据、版本与结论，工单通过不能替代逐项确认 | [回归](../lib/live/verification.test.js)、[E-VERIFY](#e-verify)、[E-DEPLOY](#e-deploy) | 真实换版后重核失效项与原件保留情况 |
| AC-ORCH-020 | 协调者宣布结束，但还有必需问题或阻断反证 | 已有实现 | 自动化已验 | 提交和接受均核对未决项、反证、必需任务取消授权及产物归属 | [回归](../lib/live/collab-handoff.test.js)、[E-PROBE](#e-probe)、[E-SYNC](#e-sync)、[E-CANCEL](#e-cancel)、[E-HANDOFF](#e-handoff) | 真实阻断后由获授权者记录取消理由和影响，再验证父节点交接 |
| AC-ORCH-021 | Agent 未经授权签收 AC，或申请豁免硬规则 | 部分实现 | 首交通过 | 签收核对身份和授权，例外与原失败可追溯 | [回归](../lib/live/acceptance-signature.test.js)、[E-C1](#e-c1)、[E-VERIFY](#e-verify)、[E-ACCESS](#e-access) | 补跨入口越权拒绝、获准风险与硬节点不可豁免的组合验证 |
| AC-ORCH-022 | 群与面板重复或迟到提交业务决定 | 已有实现 | 自动化已验 | 统一请求按身份、问题与版本去重，已提交重放和缺回执可对账 | [回归](../lib/live/unified-request-hardening.test.js)、[E-CHANNEL](#e-channel)、[E-ACCESS](#e-access)、[E-UI](#e-ui) | 复测真实群与面板并发提交和提交后崩溃 |
| AC-ORCH-023 | 确认后系统收紧权限，Agent 或旧入口尝试交付 | 部分实现 | 首交通过 | 内核授权可读写，收紧后旧身份被拒，写入有版本检查 | [回归](../lib/live/kernel-access.test.js)、[E-C1](#e-c1)、[E-ACCESS](#e-access)、[E-RUN](#e-run) | 逐入口回放在飞撤权及放宽配置不追授旧任务 |
| AC-ORCH-024 | PR head、CI、候选或部署环境不匹配 | 已有实现 | 首交通过 | 候选绑定 PR head、CI 和部署批次，终点分别判定 | [回归](../lib/live/ci-lifecycle.test.js)、[E-C1](#e-c1)、[E-CANDIDATE](#e-candidate)、[E-DEPLOY](#e-deploy) | 用本版真实平台记录复核换头及错误环境不放行 |
| AC-ORCH-025 | 建任务/预留/投递后进程退出，旧实例仍尝试写入 | 部分实现 | 自动化已验 | 接管保留动作与未知占用，交接后旧写者失效 | [回归](../lib/live/legacy-inflight-handoff.test.js)、[E-STATE](#e-state)、[E-KERNEL](#e-kernel)、[E-CONTROL](#e-control)、[E-RESERVE](#e-reserve) | 跨进程在投递和落回执间强杀，核对接管后单次副作用 |
| AC-ORCH-026 | 用户停止协同或目标时仍有运行和迟到消息 | 部分实现 | 首交通过 | 停止阻断新派发，未确认退出保持占用，迟到结果受约束 | [回归](../lib/live/goal-stop-reconciliation.test.js)、[E-C1](#e-c1)、[E-RUN](#e-run)、[E-SYNC](#e-sync)、[E-START](#e-start)、[E-RESUME](#e-resume) | 真实停止 DSH 和 CLI，分别记录受理、退出及迟到消息 |
| AC-ORCH-027 | 推送响应丢失或不知道 worker 是否启动 | 已有实现 | 首交通过 | 双模式退出未知不推进，缺少确认字段继续等待，支持原运行核对 | [回归](../lib/live/shared-constraints.test.js)、[E-C1](#e-c1)、[E-RUN](#e-run)、[E-CHANNEL](#e-channel)、[E-USAGE](#e-usage) | 复演推送丢响应和 worker 失联，核对无重复提交或重跑 |
| AC-ORCH-028 | 嵌套返工、改派或消息循环耗尽目标额度 | 部分实现 | 自动化已验 | 运行名额、统一并发池和无进展停车保留，程序占槽单列 | [回归](../lib/live/concurrency.test.js)、[E-C1](#e-c1)、[E-USAGE](#e-usage)、[E-SYNC](#e-sync)、[E-START](#e-start)、[E-RESERVE](#e-reserve) | 嵌套返工与唤醒竞争最后名额，跨台账故障后验证占用 |
| AC-ORCH-029 | 部分后端缺 usage 或内部子代理不可观测 | 部分实现 | 自动化已验 | 缺用量仅标记统计缺口，区分明确额度耗尽与一般限流，桥接移除 Token 门槛 | [回归](../lib/live/backend-quota.test.js)、[E-C1](#e-c1)、[E-USAGE](#e-usage)、[E-BACKEND](#e-backend)、[E-RESERVE](#e-reserve)、[E-BRIDGE](#e-bridge) | 实测各后端重置与恢复，披露子代理不可见范围，验证覆盖率分母 |
| AC-ORCH-030 | 用户查看一个真实受阻协同并作决定 | 部分实现 | 待真实验收 | 目标概览、待办、候选和交接材料可定位，部分路径有历史走查 | [回归](../lib/live/cockpit-model.test.js)、[E-C1](#e-c1)、[E-UI](#e-ui)、[E-COORD](#e-coord) | 让操作者在真实阻塞现场仅凭页面作决定并追踪结果 |
| AC-ORCH-031 | 旧目标、未知模板或损坏台账进入新版本 | 已有实现 | 自动化已验 | 旧数据预览、显式快照迁移、未知模板和损坏台账保护可用 | [回归](../lib/live/legacy-migration.test.js)、[E-CONFIG](#e-config)、[E-STATE](#e-state)、[E-KERNEL](#e-kernel) | 对存量副本演练升级回滚，核对旧队列无双推进 |
| AC-ORCH-032 | 真实缺陷需要至少两位 Agent 交换证据并修正计划 | 部分实现 | 待真实验收 | 计划、交流、实例派单、交接及独立复核已有分段执行证据 | [回归](../lib/live/collab-goal-sync.test.js)、[E-SYNC](#e-sync)、[E-COORD](#e-coord)、[E-VERIFY](#e-verify) | 同一真实缺陷留存两人交换、实际改计划、实现、复核、验证及终点 |
| AC-ORCH-033 | 真实收敛任务发生代码复发、环境故障和部署版本变化 | 部分实现 | 待真实验收 | 部署批次、发现分类和换版复验有自动化基础 | [回归](../lib/live/deployment.test.js)、[E-DEPLOY](#e-deploy)、[E-VERIFY](#e-verify) | 在授权 UAT 执行复发、环境故障及换版终检并留验收回执 |
| AC-ORCH-034 | 约定负载下重放、故障、越权及多后端差异组合测试 | 部分实现 | 待真实验收 | 约定负载、重放、故障、越权及多后端组合已有可运行入口 | [回归](../lib/live/load-replay.test.js)、[E-RUN](#e-run)、[E-KERNEL](#e-kernel)、[E-BACKEND](#e-backend)、[E-INTEGRATE](#e-integrate) | 保存实测分布及环境，另测真实后端退出、故障恢复和资源边界 |
| AC-ORCH-035 | 群消息与面板请求经评估进入系统，含无权发送者和含糊请求 | 部分实现 | 自动化已验 | 来源评估、名单、预览不消费及正式接单有测试 | [回归](../lib/live/engine-intake-preview.test.js)、[E-CHANNEL](#e-channel)、[E-MATCH](#e-match) | 真实接入重放无权、含糊与普通请求，核查澄清和授权 |
| AC-ORCH-036 | 重放消息或定时触发命中已有、已停止或额度耗尽工作 | 已有实现 | 自动化已验 | 定时触发预留、重复抑制、停止及生命周期检查有回归 | [回归](../lib/live/schedule-reservation.test.js)、[E-CHANNEL](#e-channel)、[E-STATE](#e-state) | 合并测试消息重放与定时竞争，确认不恢复旧授权或越权外发 |
| AC-ORCH-037 | 保存无效后端/权限配置，或修改在用岗位/实例与预算策略 | 已有实现 | 自动化已验 | 配置保存和恢复前预览影响，保留生效快照与脱敏信息 | [回归](../lib/live/config-preview.test.js)、[E-CONFIG](#e-config)、[E-TEAM](#e-team)、[E-UI](#e-ui) | 走查在用岗位与后端修改后新旧运行实际配置 |
| AC-ORCH-038 | 页面可刷新但引擎停滞，用户暂停派发后查看在飞任务 | 已有实现 | 自动化已验 | 引擎停滞、暂停、队列与核验失败可区分显示 | [回归](../lib/live/i18n-engine-status.test.js)、[E-UI](#e-ui)、[E-RUN](#e-run) | 现场暂停派发并保留在飞任务，核对可见状态与实际退出 |
| AC-ORCH-039 | 独立服务模式下关闭面板或重载 DSH 插件 | 尚未实现 | 待验 | 独立控制器和持久化可用，尚无完整常驻业务调度与插件重连链路 | [回归](../lib/live/orchestration-control.test.js)、[E-KERNEL](#e-kernel)、[E-DESIGN](#e-design)、[E-MIGRATE](#e-migrate) | 独立服务持续运行时关闭面板并重载插件，验证重连不重复启动 |
| AC-ORCH-040 | DSH 退出，同时有 DSH 与不依赖它的 CLI 任务 | 尚未实现 | 待验 | 可核对旧在飞动作，尚无 DSH 退出后双后端独立调度闭环 | [回归](../lib/live/legacy-inflight-handoff.test.js)、[E-KERNEL](#e-kernel)、[E-BACKEND](#e-backend)、[E-MIGRATE](#e-migrate) | 并跑真实 DSH 与 CLI 后退出宿主，验证 CLI 继续且 DSH 先核对 |
| AC-ORCH-041 | DSH 与至少一个 CLI 后端的 Agent 交换证据并调整任务 | 部分实现 | 待真实验收 | 执行桥接入任务包、身份、工具、证据交换、降级修订和换后端接手 | [回归](../lib/live/cross-backend-bridge-wiring.test.js)、[E-BRIDGE](#e-bridge) | 真实 DSH 与 CLI 互换证据并改派，验证取消、工具缺失与新 Run 接手 |
| AC-ORCH-042 | 另一入口提交伪造身份/旧版本命令，或内核不可达时提交决定 | 部分实现 | 自动化已验 | 权限读写、旧命令拒绝、请求幂等及部分 HTTP 写代理可用 | [回归](../lib/live/kernel-access.test.js)、[E-ACCESS](#e-access)、[E-KERNEL](#e-kernel)、[E-UI](#e-ui)、[E-MIGRATE](#e-migrate) | 断连后走查缓存时间、未知命令和重连对账，禁止假保存 |
| AC-ORCH-043 | 嵌入模式向独立内核交接及回滚，旧进程仍有在飞任务 | 部分实现 | 待真实验收 | 迁移清单、所有权代号、在飞接管及旧实例拒写有回归 | [回归](../lib/live/legacy-inflight-handoff.test.js)、[E-KERNEL](#e-kernel)、[E-STATE](#e-state)、[E-CONTROL](#e-control)、[E-ACCESS](#e-access)、[E-HANDOFF](#e-handoff)、[E-RESERVE](#e-reserve)、[E-MIGRATE](#e-migrate) | 对真实运行副本演练停写、交接与回滚，核对所有动作键和占用 |
| AC-ORCH-044 | 未启动 DSH，独立启动内核并通过控制入口运行已核验 CLI 任务 | 已有实现 | 自动化已验 | 独立命令可运行固定 Codex 探针，支持配置、停止、恢复与产物读取，已有历史 CLI 冒烟 | [回归](../lib/live/orchestration-control.test.js)、[E-KERNEL](#e-kernel)、[E-DESIGN](#e-design)、[E-CONTROL](#e-control)、[E-RESUME](#e-resume)、[E-MIGRATE](#e-migrate) | 在当前版无宿主环境复验固定任务并记录版本与产物，业务调度另计 |
| AC-ORCH-045 | 新目标提出普通计划调整，观察若干轮后满足提示条件 | 已有实现 | 自动化已验 | 普通只读调整按目标累计观察次数，达到阈值仅提示，采纳需明确许可 | [回归](../lib/live/coordination.test.js)、[E-TEAM](#e-team)、[E-COORD](#e-coord) | 真实走查默认等待、忽略提示、授权特定类别和其他类别仍等待 |
| AC-ORCH-046 | 用户收紧自动采用，或契约改变后旧页面/在飞任务继续操作 | 部分实现 | 自动化已验 | 策略收紧与契约换版后重新检查，旧决定不再有效 | [回归](../lib/live/stale-decision.test.js)、[E-TEAM](#e-team)、[E-ACCESS](#e-access) | 并发收紧与自动派发，核对新动作停下、已执行事实保留 |
| AC-ORCH-047 | 用户整体采纳或要求修改一组关联计划变化，原修订已被替代 | 部分实现 | 待真实验收 | 计划按完整修订决定，请求修改须说明原因，采纳结果可对账 | [回归](../lib/live/unified-request.test.js)、[E-COORD](#e-coord)、[E-TEAM](#e-team) | 真实计划审阅后模拟执行失败，核对原采纳和执行历史不丢 |
| AC-ORCH-048 | 人离线时出现需决定的问题，主动提醒失败或用户仅已读 | 部分实现 | 自动化已验 | 持久待办、通知失败恢复、提醒合并和关闭同步有回归 | [回归](../lib/live/attention-priority.test.js)、[E-CHANNEL](#e-channel)、[E-UI](#e-ui) | 离线演练首次提醒不受催办间隔影响，已读不放行且无关工作继续 |
| AC-ORCH-049 | 从目标概览查看推进中或等待决定的协同 | 部分实现 | 待真实验收 | 目标摘要、下一步、任务抽屉、长消息原文与交接包已有入口 | [回归](../lib/live/message-archive.test.js)、[E-UI](#e-ui)、[E-COORD](#e-coord) | 真实协同按概览到证据逐层走查，检查未知与待决定提示 |
| AC-ORCH-050 | 需人决定时通过 Octo 主动提醒，含手工目标和发送结果未知 | 部分实现 | 待真实验收 | 计划通知绑定目标群、编号、修订和动作，未绑定不发送 | [回归](../lib/live/octo-plan-reply.test.js)、[E-CHANNEL](#e-channel) | 获授权群实测立即提醒、未知结果核对及详情一致性 |
| AC-ORCH-051 | 在 Octo 回复采纳、要求修改或不采纳，同时出现旧码、无权回复和面板并发处理 | 已有实现 | 待真实验收 | 群内三种回复、发送权限、旧码、歧义及面板竞争已有协议回归 | [回归](../lib/live/octo-plan-reply.test.js)、[E-CHANNEL](#e-channel)、[E-COORD](#e-coord) | 真实群执行采纳、修改、拒绝和重复竞争，确认无需二次确认 |
| AC-ORCH-052 | 多目标存在多个独立决定和重复提醒 | 已有实现 | 自动化已验 | 支持置顶、按阻塞影响及等待时长排序、合并提醒与独立关闭 | [回归](../lib/live/attention-priority.test.js)、[E-UI](#e-ui)、[E-CHANNEL](#e-channel) | 多目标现场走查提醒合并后决定不串单且权限不变 |
| AC-ORCH-053 | 启动协同、将调查任务指派协调者，或协调者失效 | 部分实现 | 待真实验收 | 协调者专职限制、实例交接、替换前校验与失败回滚有测试 | [回归](../lib/live/coordination.test.js)、[E-TEAM](#e-team)、[E-COORD](#e-coord)、[E-BRIDGE](#e-bridge) | 真实协调者失效后验证旧执行核对、未受影响任务继续和角色隔离 |
| AC-ORCH-054 | 协调者空闲、密集事件到达、停止或余额不足 | 部分实现 | 自动化已验 | 唤醒按事件合并并检查运行次数、并发与已知后端额度等待 | [回归](../lib/live/coordination.test.js)、[E-SYNC](#e-sync)、[E-USAGE](#e-usage)、[E-START](#e-start)、[E-RESERVE](#e-reserve) | 注入密集事件叠加停机和后端耗尽，验证只留事件不调用模型 |
| AC-ORCH-055 | 同一岗位创建两位成员，每位执行或唤醒多次 | 部分实现 | 待真实验收 | 同岗实例独立、角色版本冻结、运行归属及定向投递有回归 | [回归](../lib/live/roles.test.js)、[E-TEAM](#e-team)、[E-PROBE](#e-probe) | 真实同岗双实例多轮运行，核对会话隔离、Run 与成员数量 |
| AC-ORCH-056 | 只读审阅岗位收到改代码任务，或临时提示词与岗位冲突 | 部分实现 | 自动化已验 | 只读岗位检查自由文本与结构化写意图，支持冲突确认和改派 | [回归](../lib/live/role-guard.test.js)、[E-TEAM](#e-team)、[E-RUN](#e-run) | 语义模糊及临时改派用真实执行复验，抽查运行时越权拦截 |
| AC-ORCH-057 | 无合适岗位，协调者生成、保留、复用并删除岗位，含重复请求和在用实例 | 已有实现 | 自动化已验 | 岗位草案随采纳发布，支持按内容复用、影响预览和停用后历史查询 | [回归](../lib/live/roles.test.js)、[E-TEAM](#e-team)、[E-COORD](#e-coord) | 重放完整计划并核对筹备消耗、删除后禁用及不自动增权 |
| AC-ORCH-058 | 用户仅配置有效运行环境，未手工定义团队，或成员申请增援/退出 | 部分实现 | 待真实验收 | 默认岗位、协调者自动挂接、初始组队及成员建议可进入修订 | [回归](../lib/live/coordination.test.js)、[E-TEAM](#e-team)、[E-COORD](#e-coord) | 空白环境仅配置后端，观察团队和计划同步审批，未授权不启动 |
| AC-ORCH-059 | 升级旧 Bot 引用、修订岗位或替换在用实例 | 已有实现 | 自动化已验 | 旧 Bot 映射、岗位版本冻结、实例替换及历史回查已有路径 | [回归](../lib/live/legacy-compat.test.js)、[E-TEAM](#e-team)、[E-STATE](#e-state) | 旧库迁移再回滚，核对旧 botId 和运行历史不变且无重复执行 |

## 证据目录

### E-C1

[C1 真实验收记录](c1-acceptance-2026-12-11.md)。真实记录的版本、目标、Run、执行身份及受限放行以该记录为准。

### E-CORE

[固定工作流](../lib/live/workflow.js) · [控制器回归](../lib/live/workflow-run.test.js)。

### E-COORD

[协同台账](../lib/live/coordination.js) · [协同单测](../lib/live/coordination.test.js) · [面板协同视图](../client/src/coordination.js)

### E-CANDIDATE

[候选与原件回归](../lib/live/candidate.test.js) · [执行器回归](../lib/live/executor.test.js)。

### E-ACCESS

[目标访问授权](../lib/live/goal-access.js) · [共享策略规则](../lib/goal-access-policy.js) · [内核授权存储](../lib/orchestration/access-policy.js) · [Host API 回归](../lib/live/api.test.js) · [迁移目录插件路由访问回归](../lib/live/legacy-http-write.test.js) · [内嵌/独立共享约束回归](../lib/live/shared-constraints.test.js) · [内核授权入口回归](../lib/live/kernel-access.test.js)。独立内核目录现按根目录→`legacy/runtime/state`→`legacy/state` 解析 `goal-access.json`，并在无内嵌 Engine 时从旧 `live-state.json` 解析工单/Run 的目标归属；缺策略保留原认证边界，坏策略 503 失败关闭（含未知字段、非法 peer 与重复项），未授权目标 404、全局集合 403，撤权与重启后保持，过期/伪造授权仍拒绝。独立内核目录提供 `access-show`/`access-set /abs/policy.json`（`KernelControl.accessShow/accessSet`）：在单控制者锁与迁移守卫下读取有效策略并在实际变更时只写私有运行副本 `legacy/runtime/state/goal-access.json`（0600），操作者与原因必填，严格 v1 校验与规范摘要，相同策略幂等不重复审计，追加式审计账本 `goal-access-ledger.json` 与崩溃恢复日志 `.goal-access-journal.json`，根目录遮蔽拒绝写入，未迁移/回滚/坏策略/坏账本/待恢复歧义失败关闭，不在根目录写旧 Engine 文件也不改迁移快照；插件 HTTP 与 `canCancelRequiredTask` 即时生效、撤权后旧链接不可读、重启保持。真实多成员签核待验。

### E-RUN

[执行器](../lib/live/executor.js) · [Engine 回归](../lib/live/engine.test.js) · [CLI 适配](../lib/live/worker-cli.test.js)。

### E-STATE

[台账回归](../lib/live/workflow-store.test.js) · [持久结果](../lib/live/goals-persistence-outcome.test.js) · [上轮修复与包验证](handoff.md)。

### E-KERNEL

[A0-A 存储分片与边界](plans/a0/storage-slice.md) · [SQLite 存储](../lib/orchestration/store.js) · [本地持久回执](../lib/orchestration/receipts.js) · [请求编码](../lib/orchestration/request.js) · [策略与预算](../lib/orchestration/policy.js) · [产物登记](../lib/orchestration/artifacts.js) · [旧状态迁移](../lib/orchestration/legacy.js) · [旧领域兼容](../lib/orchestration/legacy-compat.js) · [旧领域运行时](../lib/orchestration/legacy-runtime.js) · [旧目标轮次](../lib/orchestration/legacy-goals.js) · [旧程序节点](../lib/orchestration/legacy-program.js) · [旧台账记录](../lib/orchestration/legacy-records.js) · [旧 HTTP 兼容代理](../lib/orchestration/legacy-http.js) · [共享目标访问策略](../lib/goal-access-policy.js) · [内核目标授权存储](../lib/orchestration/access-policy.js) · [回执/升级回归](../lib/live/orchestration-receipts.test.js) · [持久读取边界回归](../lib/live/orchestration-receipt-boundaries.test.js) · [跨进程/事务回归](../lib/live/orchestration-store.test.js) · [目录与 SQLite 侧车路径回归](../lib/live/orchestration-store-paths.test.js) · [旧状态迁移回归](../lib/live/legacy-migration.test.js) · [旧领域兼容回归](../lib/live/legacy-compat.test.js) · [旧领域运行时回归](../lib/live/legacy-runtime.test.js) · [旧程序节点回归](../lib/live/legacy-program.test.js) · [旧 HTTP 写代理回归](../lib/live/legacy-http-write.test.js) · [内嵌/独立共享约束回归](../lib/live/shared-constraints.test.js) · [内核授权入口回归](../lib/live/kernel-access.test.js) · [内嵌/独立共享约束回归](../lib/live/shared-constraints.test.js)

2026-12-19 续片：schema 6 新增不可变旧岗位定义表与旧实例表；`merge-legacy-roles`/`KernelControl.mergeLegacyRoles` 从已校验迁移快照 `legacy/state/roles.json` 严格校验岗位版本/摘要/来源/状态/`legacyBotId`/草案/审计与实例角色版本/作用域/状态/冻结说明/任务/Run/工单/退出/继任后，单事务按原 ID 幂等合并（同内容 existing，异内容或跨来源 ID 冲突 409 整批拒绝，非法定义 422 零写入，缺文件空结果，坏快照/坏存储行 503 失败关闭），不改快照、运行副本与根目录旧文件；`legacy-roles`/`legacy-state` 返回合并完整投影（逐项 `source`，保留既有字段并加法扩展 `legacyBotRoles`/`legacyRoles`/`legacyInstances` 与计数），插件 `GET engine/roles|instances` 保留既有 `roles`/`instances` 旧快照字段形状并加法返回 `legacyBotRoles`/`legacyRoles`/`legacyInstances` 完整投影；新表触发器含 BEFORE INSERT 重复主键守卫，拒绝 `INSERT OR REPLACE`/upsert 覆盖；新表计入迁移目标忙碌与回滚门槛，合并后回滚 409，回滚后仍可只读投影；已有内核/兼容写命令不改两表。回归见 `legacy-compat.test.js`。

2026-12-19 续片：旧 HTTP 受控写代理新增 `ticket/:id/{run,publish,revision,gate,answer,resume,acknowledge-run}`。`legacy-http.js` 白名单校验请求体字段与 route 覆盖，动作键由显式 `requestId`/`actionId`（1–60 位）或 route+ticketId+规范化 payload 的 SHA-256 决定；新登记返回 202，同内容重放返回 200 `replayed`/`unchanged`，同键异内容 409 `KERNEL_LEGACY_ACTION_CONFLICT`，未知工单 404 `KERNEL_LEGACY_TICKET_UNKNOWN`，字段/覆盖 400 `KERNEL_COMPAT_WRITE_INVALID`/`KERNEL_COMPAT_WRITE_UNSUPPORTED`，状态守卫 409 `KERNEL_COMPAT_TICKET_WRITE_BLOCKED`。`legacy-runtime.js` 在 `withRuntimeLock` 内把意图/决定与工单、活动同次原子写入运行副本 `live-state.json` 的 `legacyHttpIntents` 账本，回放查找先于状态守卫：`run`/`publish`/`revision`、`gate release|retry`、`answer`、`resume` 校验前置状态后把工单推进 `queued` 待旧执行器/`advance-legacy` 消费并由 `legacy-settle` 回写；`gate stop` 仅记录停止决定并置 `failed` 终态；`answer` 追加 `answers`、删除 `pendingQuestion` 并记录重跑意图；`resume` 校验中断/停止运行、`runId` 与 `canResume!==false`；`acknowledge-run` 仅写 `links.runChecks` 与 `run-check` 活动，不改 `runs`/状态/中断历史；未核对中断运行的 `run`/`publish` 继续 409 待核对后放行。不启动内嵌 Engine、不执行外部副作用、不写根目录旧文件、`legacy/state` 快照字节不变，旧写路由行为不回退；回归见 `legacy-http-write.test.js`。

2026-12-19 续片：旧 HTTP 受控写代理新增 `workflow.accept` 与 `workflow.validation.import`（AC-LEGACY-HTTP-WORKFLOW-WRITES-01/02/03）。`workflow.accept` 仅接受 `validation-only` 且含 human `accept` 节点、目标未 `done`/`stopped`/`queued`、契约已确认、上游全部成功、无 specDrift 与不可豁免硬规则、AC 求值 `passed`/`accepted-with-exceptions` 且 `expectedRevision`/`expectedTarget`/`expectedAcceptanceDigest` 与重算验收快照一致的签收；按 `requestId` 派生确定性决定 ID 并写不可变 `accept` 决定原件，写前写后重读决定与全部验证/例外原件并校验文件与 `recordRefs` 一一对应及完整元数据/摘要（缺失/空/不符的 kind/at/digest 409 待核对，不从原件回填），成功后更新签收节点、台账（`completed`/`report-delivered`/`outcome`/`acceptance`）与目标（只声明报告签收，不声明合并或部署），同请求重放返回原决定 `replayed`、异内容 409，决定已落盘而台账未提交时同请求补齐台账且不生成第二份签名；操作者由服务端从鉴权 peer 注入并忽略请求体 `actor`。`workflow.validation.import` 支持 `records`/`inputs` 整批复用 `validateVerification` 校验记录 ID/类型/非空合法时间与 AC/契约修订/规格摘要/目标/环境/AC 摘要绑定（不代填被测身份），整批任一错误 400 零写入；台账 `recordBatches` 显式记录每个 `requestId` 批次的成员数、顺序、ID 与固定摘要，重放先校验记录扫描无不可修复的缺失/不可读/索引不符并逐条核对批次成员原件与元数据（成员缺失、不可解析、摘要或元数据不符均 409 `KERNEL_LEGACY_RECORD_CORRUPT` 零写入），再比对请求批次条数/内容（缩短/扩展/内容变化 409 `KERNEL_LEGACY_RECORD_CONFLICT` 零写入）；通过后逐个原子写 0600 原件（不覆盖历史字节与时间）并单次提交 `recordRefs` 与批次元数据，返回 `created`/`reused` 与原件引用；同请求/同 ID 同内容重放不重写，已索引记录缺失/空/不符的 kind/at/digest 409 待核对且不回填，孤儿原件同内容显式重放补索引且 `created=0`，缺件/损坏/索引或批次元数据不符拒绝。`legacy-records.js` 新增共享完整性扫描、不可覆盖写入与批次元数据校验，`legacy-program.js` 验证求值统一使用；插件路由鉴权、既有旧写路由、`legacy/state` 快照与内嵌行为不回退，不升 `package.json` 版本、不改 `CHANGELOG.md`、不改客户端；回归见 `legacy-http-write.test.js` 与 legacy/shared 全量套件。

2026-12-19 加固（AC-LEGACY-HTTP-WORKFLOW-WRITES-01/02/03）：`workflow.accept` 拒绝数组/对象/布尔等非标量 `expectedRevision`（400，不落决定）；`workflow.validation.import` 在整批校验前拒绝 `ledger.specDrift` 或 `goal.specs.digest` 与契约 `specDigest` 不符的过期请求（409，零写入）；跨 `requestId` 复用同 ID 同内容记录时，`recordBatches` 对正常成员保持 `{index,id,digest}`，对复用原件额外记录 `originRequestId`/`originRequestIndex`，同请求重放与混合批次重放保持 200 幂等且不重写历史原件。`legacy-http-write.test.js` 28/28（新增 3 项先红后绿），完整闸门结果见交付记录。

2026-12-19 续片（AC-LEGACY-INFLIGHT-HANDOFF-01/02/03）：`legacy.js` 的 `preview-legacy` 在保留原阻塞项的同时输出 `handoff`（`legacy-inflight-handoff.v1`，逐项记录工单/预留/唤醒/实例 Run 的类型、稳定 ID、来源路径、原状态、规范快照与摘要，并绑定源根与快照摘要）；`migrateLegacyState` 支持 `{ allowInflight: true, handoff }`，缺省仍返回 `KERNEL_MIGRATION_BLOCKED`，非法选项 `KERNEL_OPTIONS_INVALID`，清单不匹配/篡改 `KERNEL_MIGRATION_HANDOFF_MISMATCH`，源变化 `KERNEL_MIGRATION_SOURCE_CHANGED`，拒绝时零写入；清单写入 manifest、`summary_json` 摘要/计数并纳入 `verify-migration` 校验与幂等/冲突判定；存在接管事实时 `rollback-migration` 以 `KERNEL_ROLLBACK_BLOCKED` 拒绝并保留快照。`legacy-runtime.js` 在首次装配运行副本（marker 缺失时仅对无运行事实场景丢弃半成品重新收敛，marker 记录 `handoffDigest`）把接管的工单/预留/唤醒/实例 Run 冻结为 `unknown` 且保留原预算与并发份额，工作流节点停 `waiting-external`（`workflow.handoff-unknown`）并返回等待结果，不自动重放、释放或伪造成功；`advance-legacy` 重复推进与重启幂等；复核后新增受控 `reconcile-handoff` 与既有结算路径恢复闭环（见下段）。`scripts/kernel-control.mjs` 新增 `migrate-legacy <source> --allow-inflight <manifest.json>`，服务层透传参数；控制者排他锁继续拒绝旧写入者打开同一目标。回归见 `lib/live/legacy-inflight-handoff.test.js`（9 项，先红后绿）及既有 `legacy-migration.test.js`/`legacy-runtime.test.js`。复核补强：接管清单严格拒绝顶层/项未知字段，空清单不再阻断回滚；marker 缺失时仅对与冻结种子逐字节一致的未改动副本可重装配，已含核对/结算事实即返回 `KERNEL_LEGACY_RUNTIME_CORRUPT`；新增 `reconcile-handoff <input.json>` 与 `KernelControl.reconcileHandoff` 受控人工核对入口，要求 `requestId/itemId/outcome/actor/reason`，仅接受已冻结项，写 `handoff-reconciliations.json` 不可变账本（同请求幂等、异内容或重复决定 409），工单复用 `legacy-settle`、工作流预留复用既有槽位核对并恢复节点 `pending`、协调预留/唤醒/实例 Run 按结论转终态，全部核对后等待台账恢复 `active`，无证据不恢复、不自动重放；`legacy-settle` 等既有核对路径在接管项全部处理后同样解除 `waiting-external` 并继续推进。仍待验：真实旧 Engine 进程停机切换、真实服务重启与业务验收；文档与 changelog.d 已补，不改客户端与版本。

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

[岗位与实例](../lib/live/roles.js) · [岗位版本、同岗实例、历史映射与交接](../lib/live/roles.test.js) · [目标挂接与策略交集](../lib/live/goal-collab-attach.test.js) · [协同计划与策略回归](../lib/live/coordination.test.js) · [Engine](../lib/live/engine.js)

### E-SYNC

[工作流执行桥](../lib/live/collab-exec.js) · [节点事件、后继、唤醒与目标停止](../lib/live/collab-goal-sync.test.js) · [协调者输出](../lib/live/coordination-run.js) · [实例执行](../lib/live/executor.js)

### E-PROBE

核对 [Engine.addCollaborationMessage](../lib/live/engine.js) 和 [CoordinationStore](../lib/live/coordination.js) 的 `addMessage`、`submitConclusion`、`decideConclusion`。发言可带 fromInstanceId、taskId、replyTo、clientId，成员建议的 targetInstanceId 不用于消息收件。不能据此认定两个实例定向互通。

修复前在两个独立临时目录分别调用 CoordinationStore。每次 load、创建协同、提出并采纳单任务计划 r1、把任务更新为 succeeded。以下为存储层实测，未调用真实模型、外部交付或生产 API。

| 追加操作 | 1.8.5 实际结果 | 修复后回归结果 |
| --- | --- | --- |
| addMessage 写入关联此任务的 conflict，保持 open，再提交并接受结论 | 协同 closed，冲突仍 open | 提交被拒；提交后才出现问题时接受也被拒，解决后可正常关闭 |
| 提交 r1 结论，另提并采纳带新任务的 r2，再接受 r1 结论 | 协同 closed，currentPlanRevision 为 2，新任务仍 planned | 接受旧结论被拒，r2 任务全部完成后也不放行旧结论 |

[存储反例](../lib/live/coordination.test.js) · [自动收口](../lib/live/collab-goal-sync.test.js) · [接口](../lib/live/api.test.js) · [面板](../client/src/coordination.js)。三个新增存储反例先失败后通过。当前把未解决的 question 和 conflict 均视作阻断项，answer 不替代显式解决。非阻断观察、备注及结论中的说明性未知项允许交接，未做自由文本语义裁决。停止和废弃任务须有取消理由与影响，变更后旧结论失效。另有后继提前就绪反例先失败后通过。缺说明时阻止计划任务就绪、启动和派单，补齐后取消信息随协同工单传递。修复不重写历史已关闭记录。

### E-START

[启动检查](../lib/live/engine.js) · [统一并发池](../lib/live/concurrency.js) · [并发池专项](../lib/live/concurrency.test.js) · [协同额度与唤醒互斥](../lib/live/coordination.js) · [成员执行反例](../lib/live/executor.test.js) · [迟到结果反例](../lib/live/coordination.test.js) · [程序槽位反例](../lib/live/workflow-run.test.js) · [排队与额度反例](../lib/live/collab-goal-sync.test.js) · [工作流台账测试](../lib/live/workflow-store.test.js) · [engine-goals 测试](../lib/live/engine-goals.test.js) · [E-RESERVE](#e-reserve)

### E-CONTROL

[本机控制说明](plans/a0/storage-slice.md) · [入口](../scripts/kernel-control.mjs) · [控制器](../lib/orchestration/service.js) · [策略与预算](../lib/orchestration/policy.js) · [产物登记](../lib/orchestration/artifacts.js) · [旧领域兼容](../lib/orchestration/legacy-compat.js) · [旧领域运行时](../lib/orchestration/legacy-runtime.js) · [旧目标轮次](../lib/orchestration/legacy-goals.js) · [旧程序节点](../lib/orchestration/legacy-program.js) · [旧台账记录](../lib/orchestration/legacy-records.js) · [旧 HTTP 兼容代理](../lib/orchestration/legacy-http.js) · [共享目标访问策略](../lib/goal-access-policy.js) · [内核目标授权存储](../lib/orchestration/access-policy.js) · [进程测试](../lib/live/orchestration-control.test.js) · [旧领域兼容回归](../lib/live/legacy-compat.test.js) · [旧领域运行时回归](../lib/live/legacy-runtime.test.js) · [旧程序节点回归](../lib/live/legacy-program.test.js) · [旧 HTTP 写代理回归](../lib/live/legacy-http-write.test.js) · [内嵌/独立共享约束回归](../lib/live/shared-constraints.test.js) · [内核授权入口回归](../lib/live/kernel-access.test.js) · [E-KERNEL](#e-kernel) · [旧状态迁移回归](../lib/live/legacy-migration.test.js) · [内嵌/独立共享约束回归](../lib/live/shared-constraints.test.js)

### E-CANCEL

[权限](../lib/live/goal-access.js) · [HTTP 反例](../lib/live/api.test.js) · [计划与在飞检查](../lib/live/coordination.test.js)。只认 Host 认证的 Peer，按目标重读授权。缺许可、伪造身份、撤权后改写、过期版本、硬节点和在飞实例均拒绝。系统停止报告不构成批准。修订不能删除必需任务或产物，新计划必须重新批准。真实多成员签核和父节点接力待验。

### E-HANDOFF

[父节点交接](../lib/live/collab-handoff.js) · [协同台账](../lib/live/coordination.js) · [工作流交接门禁](../lib/live/workflow-run.js) · [协同事件桥](../lib/live/collab-exec.js) · [交接安全反例](../lib/live/collab-handoff.test.js) · [协同交接回归](../lib/live/collab-goal-sync.test.js) · [交付校验回归](../lib/live/coordination.test.js) · [内嵌/独立共享约束回归](../lib/live/shared-constraints.test.js)。结论包新增 `deliverables`（**必须带 taskId**、产物名与证据引用，证据引用须在 `evidenceRefs` 中）与 `problems/options/acIds/risks/steps` 字段；提交与接受均校验 succeeded 任务的必需产物，取消/作废任务以已记录的取消说明代替。必需产物严格绑定任务，同名产物不能跨任务复用；证据必须属于该任务：`ticket:<该任务工单>` 或任务名下登记的 `artifact:<stateDir/artifacts 相对路径>`，后者核对路径、非符号链接、非空原件，并禁止同一证据跨任务复用。`collaboration.parent` 绑定须指向该目标工作流节点且角色以工作流权威 `taskRole` 为准（引擎创建时拒绝未知节点/角色不一致，`collab-handoff` 再以节点角色校验并阻断请求覆盖）；协同台账读取异常/损坏返回 `workflow.collab-handoff-unreadable` 并阻止父节点推进，不再默认放行。绑定的调查/设计父节点在结论验收前停在 `waiting-external`，验收后接收交接记录与摘要工件并继续后继节点。覆盖缺失 taskId、跨任务同名产物、伪造/越权/缺失证据原件、父节点角色伪造、台账读取异常、父节点字段缺失、直接交付被拒与正常接力。独立内核兼容路径现复用同一 `collaborationHandoffForNode` 与运行副本 `CoordinationStore`：父节点在子协同验收前停在 `waiting-external`，台账缺失/损坏/读取异常阻断，验收后输出 `collaborationHandoff`，重启后重试不重复执行；内嵌/独立双模式回归覆盖等待、验收、损坏、重启与幂等。真实多成员、真实子协同与人工契约决定仍待验收。

### E-RESERVE

[协同台账](../lib/live/coordination.js) · [执行器](../lib/live/executor.js) · [竞争与重载](../lib/live/coordination.test.js) · [工作流目标竞争](../lib/live/workflow-store.test.js) · [程序槽位专项](../lib/live/workflow-store.test.js) · [并发池专项](../lib/live/concurrency.test.js) · [工作流台账测试](../lib/live/workflow-store.test.js) · [内嵌/独立共享约束回归](../lib/live/shared-constraints.test.js) · [内嵌/独立共享约束回归](../lib/live/shared-constraints.test.js)

### E-RESUME

[模型入口](../lib/orchestration/model-probe.js) · [控制专项](../lib/live/orchestration-control.test.js)覆盖真实子进程夹具、仅预留、退出不明、重复恢复、重启回读、受信配置、退出未知保护、版本不匹配和产物校验。另在独立临时目录由 Codex 执行真实 CLI 冒烟。沙箱内首次未取得模型事件，改用获准的本机 Codex 0.179.0-alpha.5.1。2026-12-18 UTC 04:49:35，p0-2 在首个输出后收到 SIGTERM，claim 3 记录 cancelled、确认退出，用量未知。后继 `resume-fb85d8cad80e44b86d56941dfb0a78288504e15867f2c2575c71af92651311fd` 的 claim 5 在 04:49:41 成功，答案 42，报告 11,855 token。再次恢复返回同一回执，临时解包后的 CLI 也能读回两笔原始记录。只证明固定任务以新 Run 重做，未恢复原模型上下文，不代表业务 UAT、真实业务产物或完整 A0 验收。


### E-BRIDGE

[桥接契约](cross-backend-bridge.md) · [执行桥](../lib/live/cross-backend-bridge.js) · [执行器](../lib/live/executor.js) · [接手与协调者替换](../lib/live/cross-backend-bridge-wiring.test.js) · [历史摘要、请求去重与预留冲突](../lib/live/cross-backend-bridge.test.js) · [持久包](../lib/live/handoff-package.test.js)。后端额度分类使用模拟错误回执。普通自动工单按策略恢复，工作流、协同、手动及演练任务不走通用自动重试。

### E-INTEGRATE

[现场归属](../lib/live/site-ownership.test.js) · [整合与组合失败](../lib/live/candidate-integration.test.js) · [整合证据](../lib/live/integration-evidence.test.js) · [负载入口](../scripts/load-replay.mjs)。真实多 Agent 分支与外部平台联调仍待执行。

### E-MIGRATE

[控制入口](../scripts/kernel-control.mjs) · [迁移接管](../lib/live/legacy-inflight-handoff.test.js) · [内核授权](../lib/live/kernel-access.test.js) · [兼容写入口](../lib/live/legacy-http-write.test.js) · [业务约束](../lib/live/shared-constraints.test.js)。已有 `merge-legacy-roles`、`access-show`、`access-set`，以及 `workflow.accept`、`workflow.validation.import` 和工单执行相关受控写代理。兼容写入、运行副本推进与独立服务自行调度是不同能力。

## 剩余开发计划

下表为建议顺序，编号省略 AC-ORCH 前缀。每条 AC 归入一个主任务，跨任务的依赖和验收仍适用。P0 的现有路径修复与独立服务基础可并行。P1 的内嵌实现可先测试，独立模式投放须通过 A0。

| 优先级及任务 | 主责 AC | 开发内容与完成标志 |
| --- | --- | --- |
| P0-3 Desktop 真实协同 | 001、002、003、004、005、012、014、018、019、020、021、024、030、032、049 | 同一缺陷贯通组队、证据改变计划、合法取消、父节点交接、冻结候选、独立复核及交付。先证明缺件拒绝，再证明补齐可推进 |
| P0-4 跨后端实测 | 007、008、011、013、026、027、028、029、041、053、054、055 | DSH 和一个 CLI 定向换证并改变任务。记录取消、原运行退出、新 Run 接手、缺工具拒绝、额度耗尽及恢复。未知退出不得重跑 |
| P1 独立运行 | 025、031、039、040、042、043、044 | 先复验无宿主 CLI 和单写者迁移，再实现业务调度常驻与重连，双后端运行中退出 DSH 并回滚 |
| P1 计划、岗位与配置 | 006、009、010、015、023、037、045、046、047、056、057、058、059 | 验证无预建岗位的首次组队、定向消息、互等、权限收紧和换版恢复，复验旧 Bot 历史 |
| P1 群内决定 | 022、035、036、048、050、051、052 | 获准群验证首次提醒、三种决定、未绑定和未知回执，群与面板竞争只能有一个结果 |
| P1 运行体验与规模 | 034、038 | 现场复测性能、停滞与恢复，分开记录停止受理和实际退出 |
| P2 并行试点 | 016、017 | 以真实并行任务对比串行基线，验证写隔离、组合失败拒交及新整合候选独立复验 |
| P3 部署取证 | 033 | 获准环境执行 ADE-07/08，保留批次、断言、复发分类、换版重验和签收 |

UI-01 至 UI-05 随试点联验。覆盖工作台直达、同岗实例与实际 Run、断连恢复、键盘和窄屏、配置生效与旧快照。成员泳道仍按 Bot 分组，需逐一核对实例归属。

034 按产品 §9.1 的首轮条件记录测试机和原始分布。100 个目标中 10 个活动，每协同最多 4 成员、12 动态任务、40 条主动消息，同时执行最多 2 位。状态和详情读取、停止受理的 p95 分别要求不超过 1 秒，实际退出耗时单列。上述指标尚未实测。
