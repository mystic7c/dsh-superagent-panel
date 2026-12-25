# 超级智能体面板开发交接

## 当前主线 · `refactor/universal-runtime` 通用架构纠偏

基于架构方案第 8 节在 `refactor/universal-runtime` 分支按六个阶段推进纠偏，暂不合入 `develop`、不安装到日常 desktop DSH。

**硬原则**：
1. 真实项目零侵入，不增加面板专用配置或代码。
2. 仅保留通用执行能力 + 面板声明式配置两层架构，禁止项目专用适配器与业务协议硬编码。
3. 统一工作流、调度、授权、验收与收口机制，删除历史兼容逻辑与平行 `inspection` 路径。
4. Agent 负责自主分析、规划与执行，Host 负责权限边界、资源管理与证据核验。
5. 开发期仅使用独立测试场景与隔离 DSH 验证（`DSH_HOME=/tmp/dsh-plugin-test`），不在开发期使用真实业务仓库做验收。

**分阶段进展**：
- **阶段 1（4A · 退出条件已收口）**：更新文档与边界门禁（`check-project-boundaries.mjs` 纳入 `gates.mjs`）；重写 `lib/live/workflow.js` 为单版本语义构图器（删除 `change@4/5/6` 等旧版本表与下标切片）；撤除 `inspection.js` / `inspection-recap.js` / `observation-status.js` 平行执行与终态路径。目标表单在非 UAT 环境也可选择仅验收，切换交付模式清除该意图；确认卡、预检与群卡使用只读范围和终点文案。隔离 DSH 中两个无规格、非 `dev` 分支的独立项目已跑通真实 Agent 五节点纯验收图；当前工作树又在一次性 Host 上验证两个 API 开单及 ego 浏览器 `PRE` 环境草稿、确认卡和开单，三者均为 `acceptance-only` 五节点图。第三目标因同仓已有活动目标而排队，未计作本次真实 Agent 完成证据。
- **阶段 2（4B · 实例派发与跨后端权限）**：所有读写型 DSH Worker 增加工具与工作树文件读取边界，守卫无法安装时拒绝执行；CLI Worker 使用隔离 `HOME`，读写节点均因无法证明文件范围而在创建工作树前暂停。Host 一次性授权记录已绑定候选、契约、服务与租约并接入 UAT 启动、消费和清理。显式 Worker 全禁用、显式默认、手动选择、默认 Bot 所在后端及文件中显式无效后端均不再静默回退；执行器在建工作树前停车。独立 `role-guard/decision` 路由、Engine 裁决方法、客户端裁决表单及持久裁决字段已删除；结构化权限阻断与依据快照仍显示，旧裁决不再参与实例绑定或放行。普通工单可在标准运行入口指定新实例，启动前校验岗位状态、目标和仓库范围，执行时按新实例冻结说明重算权限；详情页提供选择实例并重试。声明式仓库的普通工单启动时自动创建或复用按工单、仓库、目标冻结的岗位实例；幂等键拒绝跨范围或跨后端借用。工作流和协同仍按各自计划改派。旧 `executor.workerBackend/workerModel/workerCommand` 已从当前设置、配置归一和执行器回退中移除；只带旧后端声明的文件会停止派发，显式 `executor.workers` 才能恢复。仓库令牌现只按编号读取；显式仓库的项目、分支、工作树、GitLab、UAT 与闸门不再继承顶层旧配置，GitHub 查询与工作流复核不再借用进程级令牌。
  已绑定实例的工单跳过旧 `worker-bots.json` 读取；回归用损坏旧文件验证实例派发仍进入工作树准备阶段。
  显式仓库编号只匹配对应仓库；找不到时拒绝借用默认仓库，防止工单跨目标派发。
  空状态启动不再生成虚构仓库；状态投影和令牌读取支持空仓库列表。
  旧单仓库文件的顶层路径不再自动生成执行目标；仓库须通过 `repos[]` 显式声明。
  直接仓库查询也只读取 `repos[]`，不再从顶层路径复活旧执行目标。
  显式仓库默认带通用执行配置，普通工单即使未启用目标工作流也按冻结岗位实例派发。
  仓库令牌查询仅按 `repoTokens[repoId]` 读取，旧单值 GitLab 令牌不再借给默认仓库。
  普通工单 HTTP 运行入口已拒绝 `bot` 单次改派，详情页移除旧 Bot 重跑选择器；历史运行记录仍可读。Host 的普通工单、工作流与协同直接按冻结实例派发，预检直接探测后端。工单详情不再读取 Bot 候选。已删除 Bot 管理页、旧派单设置、备注读写、文件存储、节点改派与无实例执行分支。旧链接转到实例页。跨后端验收采用拒绝未受限执行的标准，Claude 与 Codex 不具备当前所需的文件读取隔离能力。
- **阶段 3（第五批 · 正式工作流变更恢复）**：已确认的目标通过 `workflow.uat-permissions` 单独授权临时资源；开单不接受写入计划。Host 在 `start-local-uat` 核实服务身份和授权，按预留、备样、执行与回读阶段写入 `workflow/<goalId>/changes.json`；`local-uat` 只读核对并归档报告。停止、重载、超时、失败和成功都经逆序恢复，恢复不明或资源被外部改写时保留租约。复验必须重新授权，补证据不能重放写入。故障注入覆盖真实子进程写后退出、丢回执、并发修改、恢复失败和两计划共用配置；验证对象为可丢弃的条件更新 HTTP 服务。详细授权与边界见 [实例派发](instance-dispatch.md)。
- **阶段 4（第六批 · 隔离真实模型验收通过）**：纯验收由三个受限实例分别规划、首验、复核。发现入口、随机样本路径和候选原文由 Host 校验归档。首验通过后保持 `incomplete`，复核通过并核实原件完整性后才允许结案。服务型纯验收在回收后经独立节点复核 UAT 文本原件。运行 `node scripts/isolated-verify.mjs --business --model-auth --ego --timeout 700000`，用 Ego 打开日志指定文件内的隔离 URL，选好模型后在该临时目录写入非空 `ready` 文件。DeepSeek-V4.1-Flash 验证两个无规格仓库（Bearer + JSON 货箱、X-Reader + HTML 图书）均为 `completed/passed`。第三个目标在复核时保持 200 并替换箱号，复核判为 fail，目标停在 `waiting-human`。三组共 9 个实例，各观察入口一次、详情两次，源仓 HEAD 和工作区不变。真实模型验证覆盖外部只读选样；服务型文本归档另有自动化测试。
- **阶段 5（第七批 · 统一协助与状态）**：唯一仓库策略为 `workflow.execution.assistance`。L1 专项和 L2 按需团队经确认退出、权限及预算检查后运行，归还结论并释放辅助实例。Host 可对超时或丢失的只读执行发起一次诊断。驾驶舱提供首验工单、重试复核、逐 AC 补证和恢复冲突重核。隔离 Web profile 的两仓目标热加载、Ego 协助模式切换和非人工 AC 补证回执已验证。协助运行测试使用可控执行器，覆盖撤权、重载、停止和残留检查。
- **阶段 6（隔离验收）**：对解包后的 npm 工件设置 `SA_VERIFY_BUNDLE`，使用单独的临时 Web profile 和随机端口。运行 `node scripts/isolated-verify.mjs --acceptance --model-auth --ego --timeout 2400000`。只在 Ego 中打开日志指向的私有 browser-url，选择模型后在同一临时目录创建 ready。查看两种主题的驾驶舱、插件资源响应与两轮目标。等待 Host 切换到探针目录并恢复原目录，复查目标后创建 finish，确认进程成功退出并清理临时认证。两项目交叉运行 L1 和 L2，均限本地模拟服务的只读业务验收，不代表生产验收或运行中断点续接。


阶段 6 实测记录（隔离 Web，DeepSeek-V4.1-Flash，Ego）

- 解包工件 SHA-256 为 `a2a999b05b085ab2c9da5577f2dc8d2fa3e16e136ce4413ab61dbd992a3b674d`。静态检查提示 files 未列根 client.js，真实浏览器插件资源 HTTP 200，明暗主题均可用。
- Bearer / JSON 货箱项目 G-000001（L1）、G-000003（L2），X-Reader / HTML 图书项目 G-000002（L2）、G-000004（L1）。四目标均为 completed / passed，各 1/1 AC。独立复核与首验分实例，协助前后规划实例一致。
- 22 张工单全部关闭，两个团队各两次协调运行，结论均获接受。20 个实例全部退出，租约为空，原仓 HEAD 和工作树不变。热加载切换临时状态路径再切回，核对运行编号、复核证据及四个目标的界面。隔离环境未配 GitLab 令牌和通知群，有两条来源提示及两条通知拒绝，无阻塞提醒。进程退出码 0，临时目录已清理。

早期独立测试证据：`4bb0d05` 上重跑 `scripts/isolated-verify.mjs --workflow --model-auth --ego --timeout 600000`。无规格且非 `dev` 的两个临时 Git 项目经 ego 开启隔离 profile 的执行器与 DeepSeek-V4.1-Flash，自主完成正式五节点只读图；API 逐目标为 `done/completed`、5/5 节点成功、各 1/1 AC 通过，首验与复核实例分别为 `A-000002/A-000003`、`A-000005/A-000006`。两份复核原件工件的 SHA-256 与台账一致，两个原仓无改动，租约目录不存在；退出后隔离目录已清理。阶段 1 收口时当前工作树重跑一次性 Host 的双项目只读草稿、开单、热加载和空租约核验，并用 ego 从 `PRE` 环境表单开出 `G-000003`；确认卡与持久工作流图均是五节点纯验收，显示只读终点且无合并/部署承诺。`api.test.js` 76/76 通过，渲染及完整门禁结果以本阶段提交记录为准。跨后端越权、外部业务对象、写后恢复与阶段 6 的 L1–L5 完整端到端验收仍未通过。旧历史章节中的版本和真实业务项目记录仅供追溯，不代表当前分支完成度。

## 协同结论与热加载

同步视图只允许同步投影。异步核验由 refreshLedgers 等待，Engine.stop 作废旧台账与在途结果。回归用例位于 coordination.test.js，使用 --unhandled-rejections=strict 运行。

## 历史参考（改造前记录）

## G-000098 复盘后的五阶段改造

已完成。先纳入 77bc80b 热修。实例派单以 Host 持有的岗位、版本、工作类型、计划和交付权限为准。保留历史派单的兼容检查。新建仓库默认选择 DSH 实例后端，已有仓库可在设置中选用执行配置。成员页的旧版兼容入口和历史记录保留。

执行入口在 workflow-run.js、executor.js 和 agent-action.js。启用自主执行和协助策略后，执行者在主回合和闸门修复时选择动作。L1 缺少有效证据时允许补查一次。L2 策略同时受目标和仓库授权约束。保留原任务编号和必需产物，常规进度合并唤醒，独立复核必须核对原调查工单。按工单身份对账，返工以评审候选为基线。不得用协同结论直接签收目标 AC。

验证与证据见 changelog.d/autonomous-assistance-g98.md、goal-collab-attach.test.js 和 candidate.test.js。只读回放 G-000098 的 green-test-web.log，010、011、012 各命中 4、5、5 条测试。未重写历史目标。下一次获准的真实目标需记录 Claude 自主选择、协助后父实例恢复、用量及最终待办，隔离测试采用模拟模型。

## 00321 局部协同派单

G-000098 的只读计划已采纳，执行器未收到必需产物导致二次校验失败。修复点在 engine.js 和 executor.js。隔离回归见 goal-collab-attach.test.js；真实目标恢复、复核与交付进度单独跟踪。禁止直接修改运行态工单或复用旧的守卫结论。

## 00324 复盘与按需协助

程序节点跳过 Bot 岗位检查。低风险 ac-table 单测由同一候选的测试命中记录和独立评审共同判定。仅停在 MR 的工单可按匹配的 pr-ready 收据回填 CI，加载时也检查已完成目标。保留既有 AC 决定和合并权限。

协助入口和授权见 [工作流岗位派单](instance-dispatch.md)。回归入口为 workflow-receipts、workflow-run、executor、goal-collab-attach 测试及 scripts/render-check.mjs。00324 的日志回放与隔离引擎覆盖核心分支，尚未用真实目标验证多轮 CLI 协助。未迁移现有仓库配置。

## 当前在手 · 2026-12-22 · ml-ebs 本地 Agent UAT

在独立 `feature/ml-ebs-closed-loop-2026-12-22` 分支纳入原有的 `sourceTask/taskCoverage` 改动，新增 `change@5`（仅新建且范围含 UAT AC 的 ml-ebs 目标固定使用）。链路为独立复核 → 冻结候选 `scripts/dev.sh` 本地服务 → 独立 UAT 岗逐 AC 报告/导入 → `validate-acs` → 交付与 `pr-ready` → `await-deploy`。本地服务记录候选、进程组、端口、环境和停止收据；端口占用、候选漂移、未知退出阻止自动重放。逐目标权限通过目标草稿的 `uatPermissions` 显式提供；缺角色账号引用、专用数据或 CUX 写权限时启动节点等待，不执行真实测试。

验证：全仓 `npm run gates` 15/15 通过（284.3 秒）；随后补逐项操作证据引用的可读性核对及 UAT 报告失败时的服务停止，`verification.test.js` 22/22、`workflow-run.test.js` 106/106 通过。针对性工作流/目标测试 265/265、隔离服务/模板/岗位测试 25/25、`check:js` 通过。隔离 DSH profile 的 bundle 组合、Host 激活和页面 200 已验证，Desktop 未操作。未执行真实 ml-ebs UAT：`AC-IMPORT-016` 的正式表行目前只在 ml-ebs 未提交的本地规格改动中，`dev` 候选不可见；业务/审计/管理员/无权测试账号及专用数据也尚未供本次目标使用。MR/CI/部署真实状态未验证。下一步需在候选分支纳入该 AC 后，以获准测试环境和账号跑一次真实目标，核对 Agent 报告、证据引用、部署状态与最终人工对账。现有 `sourceTask/taskCoverage` 仅提示，未当作任务来源版本门禁或自动回写。

集成进展：`fix/pending-defects-2026-12-22` 经 PR #327 合入 `develop`；feature 合并该提交后，补齐目标停止/恢复/删除时的本地服务安全停止。合并后的全仓门禁 15/15 通过（285.9 秒，Host 2643/2643）；新增未知启动时拒绝删除测试单独通过。feature PR 的远端 CI 与合并状态以当前 PR 为准。

新接手的 Agent 从这里确认项目目标、已验证的结果和下一步，再用工单、当前工作树与 PR 核对。项目级交接记录跨会话仍然成立的进展。单项任务的交接随该工单或 PR 保存。

## 当前修订 · 2026-12-22 · fix/first-enable-timeout（首次启用超时与占位符）

交付分支 `fix/first-enable-timeout` 基于 develop `81367c0`，处理安装最新版后首次启用插件报「请求超时（{seconds} 秒无响应）」与宿主断开：

- **根因**：`createEngine()` 加载后 `Engine.start()` 又完整加载一次；加载与投影时每个目标调用 `OperationsStore.all()` 克隆整份约 16MB 运行台账，启动收口历史 stopped 目标又逐目标重写约 16MB `live-state.json` 并重复 claim 已停止的工作流台账。真实状态冷启动约 26 秒，超过客户端 20 秒读超时；同时 `PanelProvider` 的 caller 丢弃了 i18n 插值参数，超时文案原样显示 `{seconds}`。
- **修改**：`lib/live/operations.js` 增加只读 `readAll()`，`workflowRoundContext` 与 `goalContext` 使用未克隆视图；`Engine` 记录加载态，`start()` 仅在未加载或 `stop()` 后重载；`stopOpenTickets` 无待收口工单时跳过整份状态写入；`syncGoalWorkflowStopped` 复用预加载的只读台账，已 stopped/completed 不再 claim/重写；`client/src/api.js` 转发 `(key, values)` 并重建 client 产物。
- **验证**：全仓 `npm run gates` 15/15（282.8 秒；Host 2648/2648、release 12/12、render 940/940，1 个 UAT 环境跳过）；真实状态只读副本冷启动加载 13.1 秒→1.9 秒，`start()` 再次加载约 13 秒→36 毫秒，缓存目标视图 16 毫秒、权威视图 203 毫秒。
- **未决/下一步**：本机 desktop profile 仍安装 1.8.8-5 旧包且未操作；合入并发布新版本后，用 tarball 安装到 desktop 复验首次启用（已停止目标的存量数据应直接走只读收口，不再超时）。

## 当前修订 · 2026-12-22 · fix/pending-defects-2026-12-22（D-01/D-02/D-05/D-06/D-07）

交付分支 `fix/pending-defects-2026-12-22` 基于 develop `8cc9dbe`，处理 `../pending-defects-2026-12-21.md` 核对后仍未修复的 5 条缺陷（D-03/D-04 已由 PR #326 修复，D-08–D-17 与 P0-3 已在 develop）：

- **D-01/D-02/D-05 等待节点投影**：工作流节点按 `lastError.reasonI18n` 统一生成可读标题/原因/详情与可用动作（轮次上限→调高授权轮次/叫停/收口，AC 未收口→去验证台账确认 AC/叫停/收口，报告无效→重试/叫停/收口，未知 code 回退通用文案），nextAction、needsHumanReason 与 attention 共用同一来源；验证类节点 waiting-human/waiting-external 投影 `pendingAcs`（含复核通过后的 `suggestedObserved`/`suggestedEvidenceRefs` 预填）、`acCounts` 与 `ledgerOutcome`；非阻塞节点不再投影历史 `lastError`，`reworkPatch` 重置待命节点清 `summary`/`summaryI18n`。驾驶舱 attention 展示节点级原因/详情，节点行按阻塞原因给主操作，逐 AC 台账为待收口 AC 提供「确认通过」弹窗（对应 `ac.confirm`）。
- **D-06 已停止目标工单收口**：`stopOpenTickets` 按状态收口全部非终态工单（queued/ready/preparing 及 waiting 类→`stopped`，working/running 停止请求标记 terminal、执行器确认后落 `stopped`，workflow-held→`superseded`，等待回答的挂起 run 记 abandoned）；`goal.stop`/群「停」同步挂起工作流台账，`goal.resume`/改范围/开队列只恢复台账不复活旧工单；`goalsView().queue` 排除 `superseded/stopped` 与 stopped 目标的工单；加载时幂等收口存量 stopped 目标遗留工单；`stopped` 纳入 ticket-status done，旧 `ready + stop.confirmedAt` 显示为已停止。
- **D-07 目标删除与级联**：新增 `goal.delete`（仅 stopped/queued/blocked，进行中或 done 拒绝；`confirm: true` + `requestId` 幂等，同键异内容冲突；working/running/preparing 工单先 409）；级联先清理本地 worktree/分支（失败中止并保留目标；保留远端分支与 PR），再原子置非终态工单 `dismissed`（reason=goal-deleted）、关闭验收记录、归档工作流台账到 `workflow-archive/`、强制关闭协同并停止未完成任务、停止/退出目标范围岗位实例、解析 inbox/attention pins、清理待发通知与现场占用，最后移除目标并写入 `goals.json` `deletions` 审计（同 requestId 重放返回原结果）；`goal.cancel` 复用同一级联；驾驶舱增加「删除目标」入口与级联影响确认框。`docs/reference/goal-contract.md` 与 `docs/pages.md` 已同步。

验证：`npm run gates` 15/15 通过（283.1 秒）；Host 全量回归 2635/2635，release tests 12/12，render-check 通过（1 项既有 UAT 归属夹具跳过）并新增 D-02/D-07 断言；新增 D-01/D-02/D-05/D-06/D-07 回归测试（goals-attention 3、goals 1、workflow-run 1、engine-goals 3、executor 1、goal-delete 4 及既有 stop/lifecycle 测试更新）。未做真实浏览器/Desktop 点击验收，未操作 Desktop profile 或真实现场，未发布/未升版本。已观察到 D-03 口径差异（授权轮次可调到低于已用但不回退已用计数）保留待确认。

## 历史修订 · 2026-12-21 · fix/g000094-execution-chain（G-000094 完整执行链）

交付分支 `fix/g000094-execution-chain`（PR #325）在 develop `45c347c`（1.8.8-2 后）上继续修复 G-000094 暴露的执行链与协同问题，同时保留前轮已合并的 D-08–D-11：

- **D-12 岗位实例绑定**：自动 Bot 节点派发前先解析显式 `assignedInstanceId`（按 id 查询实例详情，显式指派/只读夹具不因默认角色不同被误拒）；无绑定且未显式配置仓库 Bot 时，按「目标 + 节点 + 岗位 id@版本」幂等创建并激活岗位实例，写回节点与工单绑定；权限不足/岗位缺失停在 waiting-external，不伪造实例、不放宽守卫。显式仓库 Bot 保留原行为。
- **D-13 派发失败收口**：执行器 try 提前覆盖 Run 初始化、执行桥持久化、现场归属与 Worker/闸门；真实执行器已持久化 Run 后现场归属申请/执行桥失败，统一收口 Run failed、Ticket failed/`dispatch_failed`、清理 `autoRetry`/`stopRequested`、保留现场 finally 的 release/markUnknown 与预算/意图结算，工作流落节点 `retry:false` 与双语原因 `workflow.node-dispatch-failed`，禁止静默重试或错误重派。未知退出保护：存在 Worker Session、执行证据或退出未确认（`exitConfirmed=false`/`unknown`/`lost`/不可恢复中断）时，即使 `dryRun=true`、`ticket.runId` 为空且 queued 停止，也必须保留 `unknown` 占用；重试/自动派发扫描 Operations 与 state 全部历史 Run，须 `ticket.links.runChecks[runId]` 确认原退出后才允许新 Run；`acknowledgeInterruptedRun` 支持按 `run.ticketId` 核对；明确 `exitConfirmed=true` 的历史已结算 Run 不误判。**完整 Run 台账优先**：`state.runs`/`doc.runs` 只是 `summarizeRun` 精简索引（不含 `interruption`、steps、trace、worker 全量字段），现场归属核对、工作流结算、重试派发、恢复/发布与收口统一先读 `Operations` 完整台账，经 `mergeRunLedgers` 以完整记录覆盖同 id 精简索引（保留 index-only 旧行）；`publishHeldInner` 从完整台账续写而非精简行回写，`publishTicket`/`resumeInterruptedTicket` 扫描同 Ticket 全部 Run 并按退出证据拒绝，集成绑定同步写回完整台账，避免后续持久化把 `canResume=false` 等占用证据覆盖丢失。
- **D-14 / D-15 候选绑定**：自动绑定带确定性 `requestId=auto-bind-candidate:<goal>:<revision>:<candidate>` 与 `expectedRevision`/`expectedTarget`；同键同内容幂等、同键异内容冲突、过期期望零写入。绑定冻结候选只追加决定，不递增 contractRevision、不重开已完成节点；实施闸门自动绑定并在记录运行证据后推进交付。
- **D-16 岗位守卫**：指令仅由节点当前 instructions/prompt/note/task.description 构造，不复用历史 summary；完整简报/临时指令/交付类型与岗位版本校验仍生效，只读权限不放宽。
- **D-17 面板入口**：驾驶舱新增契约范围确认、冻结候选绑定（明确非验收通过）、验证证据导入与版本绑定提示，中英文 reason/文案补齐，`client/index.js`/`.map` 已重建。仅隔离渲染/API 验证，未做真实 Desktop 点击验收。
- **P0-3 自动协同**：修正带冻结候选提交的 workflow-held 工单被协同记账判为未推进、导致连续 3 次停车/退化为 Bot 串行的问题；保留显式 nodeBots/stageBots 且优先协同管理器绑定；协调者提示词注入绑定任务/岗位实例/交付物；执行器在成员终态幂等回写运行证据。隔离 E2E 验证 4 个节点各有不同实例、4 个成员运行 `progressed=true/staleRuns=0/parked=false`、独立 review 通过后绑定候选并交付 PR。

**验证口径（本地隔离）**：仓库门禁 `npm run gates` 全 15 项通过（278.6 秒）；其中 Host 全量回归 2608/2608 通过（0 失败），`lib/live/workflow-e2e.test.js` 3/3 通过（新目标、存量恢复、真实执行器 Run 后归属失败重启不重派），使用真实 Engine、岗位归属管理器/RoleStore、执行桥、WorkflowStore、真实临时 Git 仓库与 bare 远端；仅以 fakeWorker 代替模型报告、fakeGitLab 代替平台 API，未启动真实 DSH Worker 进程、未连真实 GitLab/外部模型/群，未安装或重启 Desktop、未操作 G-000094 真实现场。新增真实执行器 Run 持久化后 site claim 失败收口（不提前模拟抛错）、dryRun 占位含 Worker Session/证据/退出未确认拒绝重试、真实 Worker 未确认退出+Legacy 空 runId/queued stop 拒绝重试与核对后放行、重启恢复反例（`executor.test.js`、`operations.test.js`、`workflow-store.test.js`、`write-serialization.test.js`、`workflow-e2e.test.js`）；E2E 断言 Ticket/Run/Operations/assignment/现场/预算/节点一致收口、精简索引丢 `interruption` 时完整台账仍保留占用且重启前后不重派。门禁包含 Host 语法、客户端产物、locale keys、types、checkJs、host tests、release tests 12/12、render（1 项 UAT 归属夹具跳过）、parity 155 blocks/0 missing、states/routes/docs、method checks（architecture 未配置跳过）。最终数字见 `ac-orch-progress.md`。

**G-000094 恢复方法（本轮仅在隔离副本演练）**

1. 升级并重载后重新核对现场。旧工单 `tkt_cbf63aabdea1447c` 的 `runId` 为空，但 Operations 有 `run_a26c98a3f09d4c8d`。先核对工单、完整台账及 Worker 会话，若有新活动，暂停套用本流程。
2. 对仍在排队的旧工单请求停止。等节点进入外部等待，预留为 `unknown`。确认旧 Worker 已退出或确未启动后，在工单记录该 Run 的退出核对依据。无法确认时保持等待。
3. 在目标核对同一预留。确认未启动才选 `released`，已发生选 `consumed`。释放后本例节点自动回到 pending，等调度器派发，无需再点重试或重跑旧工单。
4. 核对岗位实例与任务绑定，按需启用并采纳协调计划（Desktop 默认关闭协同）。人工确认范围后跟踪设计、实现、候选、独立复核、验证与 PR。隔离模拟不替代 P0-3 真实验收。

**Desktop 配置核查**：Desktop 已安装 1.8.8-2；`~/.dsh/superagent/live.json` 的 `dsh-superagent-panel` 仓库 `workflow.enabled=true`、`coordination` 缺省（`normalizeRepos` 默认 `enabled=false`、auto 策略全关）、`nodeBots` 仅 `review-code=dsh-plugin-ui`；`ml-ebs` 显式 `coordination.enabled=false`；E2E 夹具显式开启 `coordination.enabled=true`、`autoStart/autoRun/autoDispatch/autoWake=true`、`autoAdopt=['initial','ordinary']` 并使用两个 Bot。本轮未修改 Desktop 配置或真实现场，不将夹具协同结果当作桌面真实验收。

**限制/下一步**：`../pending-defects-2026-12-21.md` 已补 D-12–D-17 与 P0-3，并更新 D-13 真实执行器失败收口、未知退出保护、完整 Run 台账优先与恢复方法；`docs/ac-orch-progress.md` 已同步，changelog 见 `changelog.d/fix-g000094-execution-chain.md`、`changelog.d/fix-g000094-d13-unknown-exit.md` 与 `changelog.d/fix-g000094-canonical-run-ledger.md`。P0-3 真实外部模型/真实 Worker/真实 GitLab 验收仍待做，本轮不改变 59 条 AC 结论；存量无范围目标（G-000092 类）继续不自动迁移、不回填全仓 AC。

### 前轮记录（D-08–D-11，仍有效）

- **D-11 派发与恢复**。G-000094 的需求简报在自动执行时被重复作为临时指令，导致岗位守卫误拦截。现在仅使用一次控制器生成的简报，追加指令单独校验。回放还发现需求节点会因自己生成的 AC 改变输入摘要而重开，已限定为仅对自身输出复用派发时的规格摘要。其他节点及外部变更仍检查漂移。
- **G-000094 旧现场基线**。前轮记录原工单 `tkt_cbf63aabdea1447c` queued/无 Run/原预留 reserved；恢复前必须重新只读核对，不能沿用旧快照。本轮未操作真实现场。
- **D-10 群聊自动匹配**。G-000093 原文误选 UC-METHOD-VERIFY；移除三词例外、修复编号截断、草案提示切换。仍需真实群聊验证普通「目标」指令。
- **D-08 / D-09**：无规格范围交付型目标不再加载全仓 AC，也不再绕过工作流；新建 goal-local 工作流目标由协调 Agent 生成 1–20 条目标专属 AC 并经 method@1 校验后冻结，随后进入确认/设计/开发/复核/验证/交付。显式范围与 loop 原有语义保留；旧无范围目标不自动迁移、不回填全仓 AC，投影 0/0 且无无关人工 AC 提醒，`doneWhen` 保持合并+部署判定。界面与回归随前轮完成。

## 历史修订 · fix/bridge-token-and-ac-audit

分支 `fix/bridge-token-and-ac-audit` 从 develop `6f8b9d1` 创建，基线 1.8.7。以下记录覆盖旧版进度和优先级，旧工单细节保留作历史证据。

- **P0-1** 移除桥任务包、执行、接手、协调者替换与界面中的 Token 限制。旧包按原摘要验证，新包不生成 Token 预算。接手回执沿用原预留号与 Run 身份。用量迟到不改变预留归属，改绑、越权、摘要错误和未知退出仍受保护。历史 `charges` 仅用于去重。后端明确额度耗尽仍按后端等待。
- **P0-2** 已按当前代码和测试逐条核对 [59 条 AC](ac-orch-progress.md#59-条状态)。已有实现 25 条，部分实现 32 条，尚未实现 2 条。按主要验收证据分为历史首交 8 条、自动化已验 32 条、待真实验收 17 条和待验 2 条。017 已有整合复验，041 待真实换证，039、040 仍缺常驻业务调度与宿主退出验证。独立内核支持受控 CLI 探针和旧 HTTP 代理，包括 `workflow.accept` 与 `workflow.validation.import`。
- **下一步** 按[剩余开发计划](ac-orch-progress.md#剩余开发计划)先做 P0-3、P0-4。选择获授权的新目标，保留两位成员的证据交换、分工变化、交接、复核及交付。再让 DSH 与 CLI 互换证据，覆盖停止、未知退出、换后端和真实额度恢复。未进行 Desktop 安装、真实群、模型或业务 UAT。

Host 全量回归 2578/2578 通过（并发 6），发布工具 12/12，渲染 933 项通过。另有 1 项 UAT 结果归属检查因夹具未启用 UAT 而跳过。执行桥与交接包专项 35/35 属于 Host 测试子集。首轮预览测试清理临时目录时出现 ENOTEMPTY，夹具改为等待引擎停止后重跑通过。类型、构建、词条、原型、状态、路由、文档和方法检查通过，架构规则未配置。

## 历史修订 · fix/orch-p0-closure

Token 仅作统计，旧配置中的上限不参与启动判断。未报告用量标为未知，已确认退出可继续推进。退出未知仍占运行名额，须收到同一运行的明确退出确认。迟到的累计用量只补增加部分。

内嵌执行器依据后端错误回执识别 `backend_quota`，按后端暂停自动派发。普通 429、网络错误和回答正文不触发额度等待。仅在开启自动派发且有可信重置时间或同后端手动执行成功后，普通自动工单才可重试。工作流、协同、手动和演练任务不走通用自动重试。独立模型探针返回停机原因，按需手动重试。

2026-12-19 A0-A 旧 HTTP 工作流写代理：`workflow.accept` 与 `workflow.validation.import` 加入 `legacy-http.js`/`legacy-runtime.js` 受控旧写白名单。签收按内嵌语义校验 `validation-only`/human accept 节点/目标状态/契约与上游/硬规则/验收快照，按 `requestId` 写不可变 `accept` 决定并更新台账与目标，同请求幂等、异内容冲突、决定/证据原件缺失或篡改以及 `recordRefs` 缺失/空/不符的 kind/at/digest 均 409 待核对且不自动回填、不伪造签名，决定先行落盘后同请求重放补齐台账；验证导入整批校验记录结构、时间与绑定，台账 `recordBatches` 显式记录每个 `requestId` 批次的成员数/顺序/ID/固定摘要，重放先核对全部批次成员原件与索引完整（成员缺失、不可解析、摘要或元数据不符均 409 零写入，缩短/扩展/内容变化 409 零写入），原子写 0600 不可变原件并单次提交 `recordRefs` 与批次元数据，重放不重写、已索引记录索引元数据不完整拒绝不回填、孤儿显式同内容重放补索引、陈旧/缺件/损坏拒绝。`legacy-records.js` 共享完整性读取与批次元数据校验供旧程序求值与签收校验使用；操作者由插件鉴权 peer 或直连 `local-operator` 注入，请求体 `actor` 忽略；不升版本、不改 `CHANGELOG.md`、不改客户端与内嵌行为。变更见 [存储分片](plans/a0/storage-slice.md) 与进度 [E-KERNEL](ac-orch-progress.md#e-kernel)。真实旧面板字段形态、跨进程并发与真实服务重启仍未验证。

2026-12-19 加固：`workflow.accept` 拒绝数组/对象/布尔等非标量 `expectedRevision`；`workflow.validation.import` 拒绝 `ledger.specDrift` 或 `goal.specs.digest` 与契约 `specDigest` 不符的过期导入；跨 `requestId` 同 ID 同内容复用补齐批次 origin 元数据（正常成员形状不变）使重放与混合批次幂等且不重写历史原件。`legacy-http-write.test.js` 28/28（新增 3 项先红后绿）。

按[开发和验收进度](ac-orch-progress.md)继续。历史记录中关于 Token 冻结、调高上限和用量豁免的要求已撤销。本轮未操作 Desktop，真实后端耗尽与恢复仍需单独验收。

## 项目要做什么

超级智能体面板是 DeepSeek Harness（DSH）插件。它把工单及其来源、执行、闸门、候选版本、交付和验收串进一个工作台，让操作者知道当前在推进什么、哪些结果有证据、何时需要接手。现有页面和配置见[页面说明](pages.md)及[快速开始](quickstart.md)。

当前优先级是 C1。先用一个已核验的后端和一条真实工单，验证审阅、停止后接手以及交付：操作者能找到生效契约、原 Run 与新 Run、同一个冻结候选和逐项证据，并作出一次实际决定。**C1 首交已通过并合入 `develop`（见下），试点 PR 处置已完成。当前按 AC 台账推进 C1 加固与 A0 实施，并将 UI-01–UI-05 映射进对应业务任务；发布按现有批次安排。** 多 Agent 扩展、C2 并行写入和 C3 浏览器取证各按自己的条件推进。范围和接受条件以[产品设计 1.9](product-design.md#81-准确范围)为准。

## 2026-12-18 P0 接续

本地分支 `fix/orch-p0-closure` 基于 `origin/develop` 的 `a582596`。以[本轮 P0 进展](ac-orch-progress.md#本轮-p0-进展)为当前状态，下方旧版本记录仅供回查。AC-020 旧计划和未决冲突两条反例已有修复。结论提交需刷新客户端并带计划 ID。必需任务取消按目标核对 Host Peer 许可。协同与工作流分别持久预留，有限 token 余额独占到结算。[独立命令](plans/a0/storage-slice.md)已用真实 Codex 固定算术题完成中断、确认退出、新 Run 重做与重复请求回读。未发布或迁移桌面数据。

2026-12-18 续轮补齐停止与执行许可的三个缺口：协同与工作流节点派发共用 Host 并发池（`live.json` 的 `executor.maxConcurrent` 默认 2，与协同预算 `maxConcurrent` 取更严值；配对预留只计一次，unknown 持续占用）；引擎加载时把遗留的协同 `reserved` 与工作流 `collaboration:` 尝试转为 `unknown`，保留用量占用；协调者与成员运行按有效结果记录连续无进展，连续 3 次（可由 `budget.maxNoProgress` 配置）没有计划采纳、任务成功或阻断问题/冲突解决时暂停协同，操作者显式恢复会重置计数。回归证据见台账 [E-START](ac-orch-progress.md#e-start) 与 [E-RESERVE](ac-orch-progress.md#e-reserve)。

2026-12-18 再续轮推进 A0-A 独立运行：独立控制入口升到 schema 3，支持一次性受信策略 `configure`（允许任务、`maxRuns`/`maxTokens`、固定 Codex 版本，幂等且不可静默改写）、持久运行预算行（预留/结算、未上报用量与未知退出冻结、旧 ownerEpoch 遗留预留转 unknown）、以及结果产物原子写入 `artifacts/<sha256>.json` 并通过 `artifact` 命令校验摘要读取；schema 1/2 显式升级到 3，artifacts 目录纳入私有目录校验。说明见 [存储分片](plans/a0/storage-slice.md)，证据见台账 [E-KERNEL](ac-orch-progress.md#e-kernel)、[E-CONTROL](ac-orch-progress.md#e-control)。全量验证：`node --test lib/live/*.test.js` 2223/2223、发布工具 12/12、渲染 780 项通过（另跳过 1 项 UAT 归属夹具），完整 gates 通过。未实现旧 Engine JSON 单写者迁移/兼容入口/回滚，未做真实业务后端或业务产物、真实服务重启或浏览器实测；该轮独立派发的程序任务尚未纳入统一池（后续轮次已补程序节点槽位，见下）。

2026-12-18 续轮继续推进协同收口与版本：结论包新增必需产物交付 `deliverables`（任务/产物/证据引用）及调查/设计交接字段 `problems/options/acIds/risks/steps`，提交与接受都校验 succeeded 任务的必需产物与证据引用，未解决冲突仍阻断；协同支持 `parent: { nodeId, taskRole }` 绑定，工作流父节点在结论验收前停在 `waiting-external`，验收后携带交接记录与摘要工件继续后继节点，等待审计事件不再把已成功计划任务降级为等待。验证：`node --test lib/live/*.test.js` 2225/2225、发布工具 12/12、渲染 780 项通过（另跳过 1 项 UAT 归属夹具），完整 gates 通过。未做真实多成员/真实子协同与浏览器实测。

2026-12-18 P0 漏洞修复：`collab-handoff.js` 以工作流节点权威 `taskRole` 校验交接，拒绝 `parent.taskRole` 请求覆盖/不一致；协同台账读取异常或损坏时阻断父节点推进，不再默认放行；`coordination.js` 要求交付条目必须带 `taskId`、只能匹配该任务的必需产物、同名产物不能跨任务复用，证据必须为该任务自有工单（`ticket:<ticketId>`）或任务名下实际存在且非空的 `artifact:<stateDir/artifacts 路径>` 原件，提交与接受均校验并禁止跨任务复用；协调者与执行器同步写入任务工单/产物证据引用。失败反例见 [E-HANDOFF](ac-orch-progress.md#e-handoff) 与 `lib/live/collab-handoff.test.js`；`node --test lib/live/*.test.js` 2229/2229、发布工具 12/12、渲染 780 项通过（另跳过 1 项 UAT 归属夹具）。

2026-12-18 迟到结果与程序活动并发池：执行器结算携带原 `planId`，旧计划迟到结果不能改写新计划同名任务；协调者在停止/暂停、目标停止、协同关闭或计划已换版后到达的结果只归档为说明（`action: late`）并结束唤醒，不提交计划/结论、不自动验收。工作流 `deliver/pr-ready/await-deploy/full-verify` 外部程序节点占同一并发池槽位（`kind:'program'`，不占 `agentRuns`/token 预算与豁免列表），接管遗留预留转 `unknown` 并继续占用，未知槽位阻止自动重放（`workflow.program-reconcile`）；纯台账读取不占池。验证：Host 2236/2236、发布工具 12/12、渲染 780 项通过（另跳过 1 项 UAT 归属夹具），完整 gates 通过；均为本地夹具/注入 worker，未做真实进程强杀、长期服务或浏览器实测。

2026-12-18 未知程序槽位人工核对：验证台账中 `kind:'program'` 且 `state:'unknown'` 的槽位（外部程序活动结果未知、保留并发占用并阻止自动重放）新增人工核对入口。`WorkflowStore.reconcileProgramSlot` 仅允许核对 `unknown` 程序槽位为 `consumed`（确认已发生）或 `released`（确认未发生），记录 `programReconciliation`（决定引用、结论、操作者、时间、原因）并把停在 `workflow.program-reconcile` 的节点放回 `pending`、台账 `waiting` 回到 `active`；同一决定引用幂等、另一决定拒绝、`reserved` 须正常结算、过期快照拒绝，重新武装槽位清除上一轮核对标记。`workflow.reconcile-program` 动作由服务端注入操作者（忽略请求体 `actor`），写不可变决定记录 `program-slot-reconcile`（原因、结论、操作者、槽位快照、契约修订/候选）并支持 `requestId` 幂等/冲突与目标、台账、槽位状态守卫；面板验证台账列出未知槽位并提供「核对程序槽位」确认弹窗（结论选择、必填依据、失败保留输入与 requestId 重试、回执展示），中英文案同步。补真实子进程 SIGKILL 强杀持有程序预留的台账进程回归：接管把预留转 `unknown` 占池，人工核对 `released` 后释放占用并放回节点。另覆盖核对后重新武装槽位、下一轮成功交付并结算 `consumed`。验证：Host 2240/2240、发布工具 12/12、渲染 792 项通过（另跳过 1 项 UAT 归属夹具），完整 gates 通过；未做真实 Host 停止/重启组合、长期服务或真实外部平台副作用唯一性验证。

2026-12-18 AC-005 普通只读自动采用边界：`_classifyCoordinationPlan` 收紧普通只读调整分类——改写既有任务说明、给既有只读任务新增必需产物/必需标记/工作流绑定/岗位版本、移除既有依赖、删除必需任务、新增带必需标记或 `nodeId`/`taskRole` 的只读任务都归为 `protected` 等待人工；内容不变的只读任务增减与补充等待关系仍为 `ordinary` 可自动采用；`checkRequiredRevision` 直接拒绝移除必需任务、节点/角色绑定或必需产物并补了单元反例。组合验收覆盖新增写任务/新岗位、伪装只读的新增或改绑、既有任务偷偷加必需产物/必需标记/绑定/版本、移除依赖与必需任务、以及补充等待关系仍可自动采用。验证：Host 2242/2242、发布工具 12/12、渲染 792 项通过（另跳过 1 项 UAT 归属夹具），完整 gates 通过。策略分类不做自然语言语义裁决，真实协调者输出走查仍未做。

2026-12-18 A0-A 旧 Engine JSON 预览、迁移快照与兼容入口守卫（schema 4）：`lib/orchestration/legacy.js` 与 `kernel-control.mjs` 新增 `preview-legacy`/`migrate-legacy`/`verify-migration`/`rollback-migration` 及 `status.migration`。预览只读读取旧状态目录（须属当前用户且不可由他人写）：生成已知材料（`live.json`、`live-state.json`、`goals.json`、`coordination.json`、`roles.json`、`worker-bots.json` 等配置/台账、`workflow/`、`evidence/`、`artifacts/`、`live-history/`、`patches/` 与 `*.corrupt-<n>.json`）的排序清单与 SHA-256 快照摘要，输出计数、来源水位、受影响仓库/群与旧 Bot 身份；`*.token`、`worktrees/`、`bot-notes/`、`runs/`、`worker-results/` 不复制并在清单记录原因；在飞工单/Run/唤醒、`reserved`/`unknown` 预留、未知或摘要不符模板、缺失依赖、阻塞台账、损坏 JSON、未识别条目与符号链接列为阻塞。迁移在空闲独立目标目录持锁复制快照到 `legacy/state/`、写 `legacy/manifest.json` 并逐文件复核后写入 `kernel_migrations` 行：同快照重放幂等，异快照或已有内核活动的目标冲突，失败保留已复制快照与 `legacy/failure.json`。`verify-migration` 重算清单与文件摘要并拒绝篡改；`rollback-migration` 仅在迁移后无配置/运行/事件/回执事实时标记 `rolled_back`（原因与时间）并保留快照，之后该目录拒绝新运行/配置与再次迁移；有迁移后事实时 409 拒绝。兼容入口守卫：含 `kernel.sqlite`/`kernel-owner.sqlite` 的目录被内嵌 `Engine.load()` 在任何读写前拒绝（`KERNEL_INDEPENDENT_MODE`），插件入口返回带原因的 503；`openKernelStore` 继续拒绝旧 Engine 材料目录。验证：新增 `lib/live/legacy-migration.test.js` 25 项（预览/阻塞注入/迁移/幂等/冲突/篡改/回滚门槛/CLI/插件入口/schema v3→v4 升级等）；Host 2267/2267、发布工具 12/12、渲染 792 项通过（另跳过 1 项 UAT 归属夹具），完整 gates 通过。迁移仅冻结快照与迁移身份：旧领域兼容执行层（旧 HTTP 代理、内核内继续推进旧目标/工单、旧 Bot 正式映射岗位快照）、带在飞任务交接、真实业务后端/产物与真实服务重启仍未实现。

2026-12-18 A0-A 旧领域兼容层首片（schema 5）：`lib/orchestration/legacy-compat.js`、`lib/orchestration/legacy-http.js` 与 `kernel-control.mjs` 新增 `legacy-state`/`map-legacy-roles`/`legacy-roles`/`legacy-ticket`/`legacy-actions`/`reconcile-legacy`。迁移快照 `legacy/state/` 保持不可变，兼容事实只写内核 SQLite（schema 5 新增 `kernel_legacy_roles`、`kernel_legacy_actions`，schema 1–4 均须显式升级）：只读投影输出旧目标/工单/工作流/旧 Bot/旧岗位与实例计数；旧 Bot 按旧 `importLegacyBots` 映射为不可变 `legacy-bot` 岗位快照（确定性 `R-legacy-<hash10>`、幂等、冲突/非法定义拒绝、不造实例）；确定性旧工单动作使用稳定动作 ID 与确定性工单 ID（先查台账、再查快照中同 ID 或 `workflow.key` 工单采用、否则先落 `planned` 再至多执行一次），同动作异输入 409，执行异常/未确认记 `unknown`，新控制者把旧 epoch `planned` 转 `unknown` 且不盲重试，`reconcile-legacy` 按快照对账；兼容事实同样阻止回滚，回滚后只读投影可用而兼容写被拒。插件入口对内核目录的旧 HTTP 读查询（`engine/status|goals|tickets|ticket/:id|roles|instances|bots`）代理到兼容只读入口，写调用 409 `KERNEL_COMPAT_READ_ONLY`，每次代理请求短时取控制权（并发 `KERNEL_BUSY` 503），未迁移目录 409 `KERNEL_LEGACY_NOT_MIGRATED`，不启动内嵌 Engine。验证：新增 `lib/live/legacy-compat.test.js` 9 项；Host 2276/2276、发布工具 12/12、渲染 792 项通过（另跳过 1 项 UAT 归属夹具），完整 gates 通过。兼容层仍是第一片：内核内尚无旧状态机推进/旧执行器派发，旧 HTTP 写调用未代理，旧 `roles.json` 岗位/实例未并入新内核表，真实业务后端/产物与服务重启仍未验。

2026-12-18 A0-A 内核内旧状态机推进与旧执行器派发（schema 5 续）：新增 `lib/orchestration/legacy-runtime.js`，`kernel-control.mjs` 增加 `advance-legacy`/`legacy-settle`，`KernelControl` 增加 `advanceLegacy`/`settleLegacyTicket` 并把 `legacyTicket` 的默认执行器接到内核旧领域运行副本。首次会写旧领域的兼容操作把验证过的快照一次性装配到私有工作副本 `legacy/runtime/state/`（0700/0600，`runtime.json` 记录来源快照摘要与迁移 ID），`legacy/state/` 快照保持不可变并继续通过 `verify-migration`；`legacy-state` 在副本存在时投影副本（`source: 'runtime'`）；`openKernelStore` 校验副本目录私有权限，副本事实同样阻止回滚。默认旧执行器把 `legacy-ticket` 的确定性工单以旧字段形状写入工作副本（`queued`、`origin`/`activity`、`routeSelection`），同动作/同工单先查后采用，`reconcile-legacy` 可在工作副本中按确定性 ID 或 `workflow.key` 找回崩溃遗留动作；服务层 `{ execute: null }` 仍可只登记计划。`advance-legacy` 按旧 `nextActionOf` 推进工作副本内的旧工作流目标：对账 `dispatching`/`running` 节点（报告需 `links.report.text`，变更需 `workflowHold.candidate.commit`，否则失败停车），为就绪 Bot 节点以确定性动作键/工单 ID 派发并写 `intention`/`attemptIds`/`inputDigest` 与 `budget.tickets`，复用已存在 ticket 不重复建单，尊重 `budget.limits.tickets/iterations` 与旧 `live.json` 的 `paused`/`pausedDispatch`，人工节点等 `waiting-human`，程序节点等 `waiting-external`（不伪造通过），全部成功时写台账 `completed`+终点并把目标标为 `done`/`verdict`/`endpoint`；服务层可注入旧执行器回调在同一次调用内连续推进（受 `maxPasses` 上限）。`legacy-settle TICKET_ID outcome.json` 由旧执行器回写 `status`/`report`/`candidate`/`runId`/`error`，终态同结果幂等、异结果 409。验证：新增 `lib/live/legacy-runtime.test.js` 7 项并更新 `legacy-compat.test.js`；Host 2283/2283、发布工具 12/12、渲染 792 项通过（另跳过 1 项 UAT 归属夹具），完整 gates 通过。仍未完成：非工作流旧目标轮次、程序节点真实执行、旧 HTTP 写调用受控代理、旧 `roles.json` 岗位/实例并入、带在飞任务交接、真实业务后端/产物与服务重启。

2026-12-18 A0-A 非工作流旧目标轮次推进与旧 HTTP 写代理（schema 5 续）：新增 `lib/orchestration/legacy-goals.js`，`advance-legacy` 现在同时推进工作副本中无 `workflowRef` 的旧目标：按本轮（`ticket.round`）已结算工单推进轮次，轮次/每轮工单/token 预算硬上限触发 `blocked` 与一次对应活动、上限放宽后自动 `active`+`unblocked`，记录关联工单/验收/部署活动，人工验收工单仅以显式 `acIds` ∩ `goal.specs.acIds` 标记 AC 通过（不按自由文本猜 AC、不探测仓库规格），失败工单区分环境/代码缺陷、代码缺陷降级已通过 AC 并转 `fixing`、同标题正文 issue 去重累计 `occurrences`，按仓库 `acceptance` 推进 `testing`/`waiting-deploy`/`fixing`/`verifying`/`verdict` 与 `uat_deployed_ok`/`all_acs_verified`，全部条件满足置 `done`，并按创建顺序提升无同仓活跃 loop 目标阻挡的 `queued` 目标。`legacy-http.js` 旧 HTTP 代理新增受控写白名单：`POST engine/ticket` 映射到 `legacy-ticket` 动作台账（`http-ticket-<requestId>` 或内容摘要 `http-ticket-<hash16>`，同内容幂等、异内容 409、`route.backend` 等覆盖 400 拒绝），`POST engine/ticket/:id/accept` 写入 `links.acceptance`（按仓库验收模式校验、重复幂等、`intents`），`POST engine/ticket/:id/dismiss` 仅允许旧可忽略状态并写 `dismissed`/`dismissal`，其余非 GET `/engine/*` 写调用统一 409 `KERNEL_COMPAT_WRITE_UNSUPPORTED`；`index.js` 将请求体传给代理。验证：新增 `lib/live/legacy-http-write.test.js` 4 项并在 `legacy-runtime.test.js` 增补 4 项非工作流目标测试、更新 `legacy-compat.test.js`；Host 2291/2291、发布工具 12/12、渲染 792 项通过（另跳过 1 项 UAT 归属夹具），完整 gates 通过。仍未完成：程序节点真实执行、旧 HTTP 其余写路由、旧 `roles.json` 岗位/实例并入、带在飞任务交接、真实业务后端/产物与服务重启。

2026-12-18 A0-A 程序节点真实执行与其余受控旧写路由（schema 5 续）：新增 `lib/orchestration/legacy-program.js`，`advance-legacy` 不再把程序节点一律停在 `waiting-external`：`gates` 真实核对实施节点成功与冻结候选并输出候选；`validate-acs`/`verify-acs` 读取工作副本 `workflow/<goalId>/records/*.json`（校验文件名/JSON/`recordRefs`）用纯 `evaluateAcs` 对照台账契约求值并核验 `artifacts/` 证据文件存在/非空/声明摘要，通过/带例外成功、失败记代码缺陷、其余转人工等待；`merge-findings` 解析测试报告 JSON findings、校验 target/environment 并合并台账，不合格报告把测试节点退回 `pending`（`report-invalid`），按路线区分业务/环境/代码并输出 findings/计数；`deliver` 对已交付状态直接成功，`workflow-held` 调注入 `programDeps.publish`（返回状态对象或工单补丁合并回工作副本），未注入等待，抛错记环境失败 `publish-failed` 停车且不重试远端副作用；`pr-ready` 对 `merged/deployed` 直接终点成功、其余调 `programDeps.prReady` 或等待；`await-deploy` 按仓库 `acceptance` 与部署记录身份（state/deployJob/commit/matchesHead/契约 target/environment）判定并把开放代码缺陷 finding 标 `fixed`；`full-verify`/`final-check` 通过 `programDeps.fullVerify`/`programDeps.finalCheck` 钩子执行，未注入等待。旧 HTTP 代理新增 `POST engine/ticket/:id/stop`（排队转 `ready`+`stop`，运行中写 `stopRequested`，等回答/终态 409 `KERNEL_COMPAT_STOP_BLOCKED`，重复幂等）和 `POST engine/goal/:id/action` 白名单 `goal.stop`（停止目标并停同目标排队/在飞工单）、`goal.resume`（同仓活跃 loop 阻挡时排到其后 `queued`）、`goal.close`（置 `done`、清 `stopped`、幂等）、`goal.cancel`（仅 `queued`）、`ac.confirm`（仅非工作流目标：校验 AC 属于 `goal.specs.acIds`、写 `acResults`/`acSources`/`acEvidence` 与活动并重算 `all_acs_verified`；工作流目标 409）；其余旧写继续 409 `KERNEL_COMPAT_WRITE_UNSUPPORTED`。验证：新增 `lib/live/legacy-program.test.js` 4 项，`legacy-http-write.test.js` 增 2 项并扩展插件路由测试，更新 `legacy-runtime.test.js`/`legacy-compat.test.js`；Host 2297/2297、发布工具 12/12、渲染 792 项通过（另跳过 1 项 UAT 归属夹具），完整 gates 通过。仍未完成：`full-verify`/`final-check` 内建命令执行、旧 HTTP 其余写路由（运行/发布/闸门/目标范围/工作流决定、实例/协同/设置等）、旧 `roles.json` 岗位/实例并入、带在飞任务交接、真实业务后端/产物与服务重启。

2026-12-18 A0-A full-verify/final-check 内建执行与更多旧 HTTP 受控写路由（schema 5 续）：`full-verify`/`final-check` 在未注入钩子时不再只等待——`full-verify` 核对实施工单与部署身份/批次，要求定向复验节点 `outputs.deploymentKey` 与当前部署一致（变化时把 `re-verify`/`full-verify` 退回 `pending`），按仓库 `workflow.fullVerify` 核对程序 AC 覆盖并用真实 `runCommand`（或注入 `deps.runCommand`）在仓库内执行命令（传入 `SUPERAGENT_AC_TARGET/ENVIRONMENT/DEPLOYMENT_KEY`），解析结构化 `acResults`、把输出写成 `artifacts/full-*.log` 工件并逐 AC 校验后追加 `verification` 记录到运行副本（新 `lib/orchestration/legacy-records.js` 负责幂等写入与 `recordRefs` 维护）；`final-check` 核对 full-verify 部署批次、解析定向复验报告（target/environment/checked/findings，缺失或错版本把 `re-verify` 退回 `pending` 记 `report-invalid`）、合并 findings 并校验人工处理决定原件、按路线等待/失败、核对部署与定向复验之后同版本/同部署批次的新验证证据或例外，最后在当前 target 标 `verified` 并输出计数/`endpoint: deployed`；`programDeps.fullVerify`/`finalCheck` 钩子仍可覆盖内建执行。运行副本派发 `re-verify` 时把部署批次写入工单 `workflow.deploymentKey`，`legacyNodeOutcome` 输出 `deploymentKey`。旧 HTTP 写代理新增 `POST engine/ticket/:id/automation`（规范化/合并自动化并写活动，非法时间 409 `KERNEL_COMPAT_TICKET_AUTOMATION_INVALID`）与 `goal/:id/action` 新白名单：`goal.range`（scope/env/mode/轮次/工单/token 预算、边界与同仓恢复排队、不探测规格）、`goal.notify`（通知群白名单与仓库映射）、`ac.request-evidence`（工作流目标追加证据请求记录，`requestId` 幂等/冲突）、`workflow.confirm`（确认 target/environment、变更递增契约修订并写决定记录）、`workflow.decide`（按当前 `failureDigest` 追加例外记录）、`workflow.retry`（重置失败/阻塞/等待节点并恢复台账，`requestId` 幂等/冲突）、`workflow.resolve-finding`（仅非代码缺陷，校验观察摘要并写决定记录/放回等待节点）；`ac.confirm` 对工作流目标改为追加人工 `verification` 记录并返回回执。其余旧写继续 409 `KERNEL_COMPAT_WRITE_UNSUPPORTED`。验证：`legacy-program.test.js` 增 2 项、`legacy-http-write.test.js` 增 2 项并扩展插件路由测试，更新 `legacy-compat.test.js`/`legacy-http-write.test.js` 不支持断言；Host 2301/2301、发布工具 12/12、渲染 792 项通过（另跳过 1 项 UAT 归属夹具），完整 gates 通过。仍未完成：旧 HTTP 其余写路由（工单运行/发布/关卡/回答/改派、目标自主推进/规格自举/修正、工作流签收/验证导入/用量豁免/程序槽位核对、实例/协同/设置等）、旧 `roles.json` 岗位/实例并入、带在飞任务交接、真实旧执行器进程、真实业务后端/产物与服务重启/未确认退出。

2026-12-18 已复现问题修复（共享业务约束）：先补失败反例后修复四个问题。① 独立内核迁移后未加载迁移快照/运行副本的 `goal-access.json`，未授权 Peer 仍可读取目标；`goal-access.js` 现按根目录 → 运行副本 → 迁移快照解析权限，并在独立模式从旧 `live-state.json` 解析工单/Run 的目标归属，缺策略保留原认证边界、坏策略 503 失败关闭、无权限返回 404/403；`canCancelRequiredTask` 复用同一解析。② 旧工作流兼容派发自行实现预算检查，漏掉 `agentRuns`/`tokens` 上限（额度为 0 仍可启动执行）；`workflow-store.js` 抽出内嵌与兼容共用的纯约束 `planIntentionInState`/`reserveAttemptInState`/`settleAttemptInState`/`reserveProgramSlotInState`/`settleProgramSlotInState`，兼容 Bot 派发/结算与程序槽位全部复用；未上报用量仍按共享约束保守冻结（测试夹具补旧运行 `runs` 用量上报 0）。③ 兼容父节点完成时绕过协同交接门禁；`legacy-runtime.js` 复用运行副本 `CoordinationStore` 与 `collaborationHandoffForNode`，子协同未验收时父节点停在 `waiting-external`（台账坏/不可读同样阻断），验收后输出 `collaborationHandoff`，支持重启后重试与幂等。④ 程序槽位人工核对为 `consumed`（确认外部动作已发生）后，同一动作键仍可重新预留；`reserveProgramSlotInState` 拒绝重新武装已核对为 `consumed` 的槽位（`released` 仍可重新武装），内嵌节点停在 `waiting-human`（`workflow.program-consumed`）且程序重读循环跳过，兼容程序节点同样受限；新增中英文案并重建客户端。新增 `lib/live/shared-constraints.test.js` 5 项以内嵌与独立两种模式共用场景覆盖正常、异常、重启/重开与幂等；`legacy-http-write.test.js` 增 1 项迁移目录插件路由的未授权 Peer、撤权、坏策略与重启回归。验证：Host 2307/2307、发布工具 12/12、渲染 792 项通过（另跳过 1 项 UAT 归属夹具），完整 gates 通过；均为本地夹具/独立目录自动化，不是真实业务验收。剩余风险：独立内核尚无专用目标授权变更入口（策略从迁移快照/运行副本生效，根目录旧 Engine 文件仍被内核存储拒绝）；旧兼容执行若旧执行器不写入 `runs` 用量会保守冻结 token 余额；未验证真实旧执行器进程、真实服务重启/未确认退出与真实业务 UAT。

2026-12-18 已复现问题修复（并发预留、Run 归属与统一结算）：先补失败反例后修复三个问题。① 并发调用 `advanceLegacy` 会重复发布同一程序动作且执行前未持久化预留：`legacy-runtime.js` 为运行副本写入口加入可重入互斥队列（`AsyncLocalStorage` + 按内核根目录串行），程序节点调用外部钩子前先持久化节点 `running`/attempt、意图与 `program:<key>` 槽位预留，结束后再落终态；重启恢复时遗留 `reserved` 程序槽位转 `unknown`、节点停在 `waiting-external`（`workflow.program-reconcile`）且不自动重放；内嵌 `advanceWorkflow` 同样按台账串行化。② 预算结算未校验 Run 归属：`workflow-store.js` 新增共享 `runUsageTokensOf`/`runOwnershipProblem`/`bindAttemptInState`/`settlementOutcomeOfTicket`，`reserveAttemptInState`/`settleAttemptInState` 持久化并校验 goal/node/ticket/run 身份（工单目标/节点、运行必须携带匹配 ticketId，可选 goal/node 字段须一致），同一 Run 只允许一个 worker 预留计量（同一 Run 的修复轮独立预留除外），`released` 重新武装重置运行绑定；内嵌派单绑定工单并核对操作台账 `ticketId`，执行器（含修复轮）预留/结算携带身份；`legacy-runtime.js` 结算按 `ticket.runId`/同工单 Run 解析并校验归属，不匹配则尝试转 `unknown`、节点停 `waiting-external`（`run-owner-mismatch`），绝不采纳外部用量。③ 工单明确失败后预留仍为 `reserved`：共享规则统一为成功/明确失败→`consumed`（用量只认归属 Run，缺失记 `usageReported:false` 保守冻结）、确认未启动（排队停止/排队忽略）→`released`（归还 `agentRuns`）、退出未知（`exitConfirmed:false`/interrupted/unknown/lost）→`unknown`；内嵌与兼容的终态成功/失败、交接等待、未启动等待及旧执行器异常都按此结算并落盘，异常记 `unknown` 停车且不重试。新增 `shared-constraints.test.js` 4 项以内嵌/独立双模式覆盖并发（执行中预留快照、重启/崩溃恢复）、Run 归属/单次计量（跨工单/目标/节点 4 类引用）、成功/失败（含缺用量）/未启动/退出未知结算与异常不重放；先补反例实际失败（内嵌并发发布 2 次、预留缺少 runId、显式失败后预留仍 reserved）后修复。验证：Host 2311/2311、发布工具 12/12、渲染 792 项通过（另跳过 1 项 UAT 归属夹具），完整 gates 通过；均为本地夹具/独立目录自动化，不是真实业务验收。剩余风险：旧兼容 HTTP/动作白名单尚无程序槽位人工核对入口（崩溃恢复停 `workflow.program-reconcile` 后需后续补路由或人工核对）；旧执行器若不写 `runs.ticketId`/用量会被保守拒结算或冻结；互斥为进程内 + SQLite 单控制者锁，真实多进程长期服务、真实服务重启/未确认退出与真实旧执行器进程/外部副作用唯一性仍未验证。

2026-12-18 退出未确认节点门禁（P0）：先补失败反例复现“工单 closed 且有完整报告、Run `exitConfirmed=false` 时预算已 `unknown` 但当前节点仍被判 `succeeded`、后继继续推进”；修复后 `workflow-store.js` 新增共享 `runExitUnconfirmed`（识别顶层/worker `exitConfirmed===false` 与 interrupted/unknown/lost）并在 `settlementOutcomeOfTicket` 复用；内嵌 `nodeOutcomeOf` 与兼容 `legacyNodeOutcome`（接收 Run）在成功/失败判定前拦截（保留 gate-blocked 闸门等待优先级），节点停 `waiting-external`（`run-interrupted`，沿用 `workflow.ticket-run-interrupted-waiting` 文案），后继不推进、不自动重放新尝试，预算保持 `unknown` 占用与 token 保守冻结；内嵌 step 1.1 与兼容推进循环均重读等待中的 `run-interrupted` 节点。迟到 Run 确认后 `settleAttemptInState` 允许 `unknown`→`consumed` 安全恢复（已计用量不重复收费、未计用量单次补计，记录 `reconciledFrom: 'unknown'`，额度恢复后继续后继），等待期间重复推进/重开保持幂等。新增 `shared-constraints.test.js` 2 项双模式回归，覆盖正常完成、退出未确认阻塞与预算保留/重复幂等、迟到确认恢复后继、重启前后恢复；修复前失败（节点被判 `succeeded`），修复后共享 11/11、Host 2313/2313、发布工具 12/12、渲染 792 项通过（另跳过 1 项 UAT 归属夹具），完整 gates 通过；均为本地夹具/独立目录自动化，不是真实业务验收。剩余风险：尚无操作者显式核对未确认 worker 退出并人工结算/释放 `unknown` 预留的入口（当前恢复依赖可信迟到 Run 确认，旧兼容程序槽位也仍缺核对路由）；真实服务重启/未确认退出组合、真实旧执行器进程与真实业务产物/UAT 未验。

2026-12-19 独立内核目标访问授权变更入口：先补失败测试（`lib/live/kernel-access.test.js`，5 项失败）后实现。新增共享纯规则 `lib/goal-access-policy.js`（严格 v1 校验、规范化、规范 JSON/SHA-256 摘要）与 `lib/orchestration/access-policy.js`（私有运行副本策略、追加式不可变审计账本与崩溃恢复日志）；`KernelControl.accessShow/accessSet` 与 `kernel-control.mjs access-show|access-set /abs/policy.json` 在单控制者锁与迁移/回滚守卫下读写有效目标访问策略，操作者与原因必填，输入文件经单次 fd 打开校验绝对路径、非符号链接、普通文件、属主、不可被他人写入与 64 KiB；`requiredTaskCancellers` 省略继承当前策略、显式 `{}` 清空；相同规范策略幂等不写文件不增审计，仅实际变更按需装配私有运行副本并只写 `legacy/runtime/state/goal-access.json`（0600），不写根目录旧文件、不改迁移快照/manifest；提交顺序为日志落盘→原子替换策略→替换账本→删除日志，下次在锁内按旧/新摘要恢复，第三摘要、损坏日志或账本链不符失败关闭；坏输入/坏策略/坏账本/根遮蔽/未迁移/回滚/锁占用返回稳定错误码，已初始化内核目录允许既有根目录 `goal-access.json` 覆盖文件（不覆盖写）供 `access-show` 报告来源与 `access-set` 以 `KERNEL_ACCESS_SHADOWED` 拒绝；插件 HTTP 与 `canCancelRequiredTask` 即时生效、撤权与重启保持，既有 404/403/503 与 `live-state.json` 归属不回退。验证：新增 `kernel-access.test.js` 6 项；Host 2333/2333、发布工具 12/12、渲染检查 791 项通过（另跳过 1 项 UAT 归属夹具），语法/构建一致性/词条/类型/checkJs/文档/方法检查通过；不升 `package.json` 版本、不改 `CHANGELOG.md`、schema、client 或业务路由；真实业务验收仍待验。

下一步先复核本轮剩余风险（未确认 worker 退出人工核对入口、旧执行器用量上报、旧兼容工作流程序槽位核对入口），继续处理 A0-A 兼容层后续（旧 HTTP 其余写路由、旧岗位/实例并入、带在飞任务交接、真实旧执行器进程）、真实业务产物与服务重启/未确认退出核对；用获准的新样本验证真实父节点交接、真实多成员产物/取消/未决交接、迟到结果与真实 Host 停止/重启组合，并补 AC-005 真实协调者输出的语义走查。冻结 G-000002 保持只读。回归和边界见台账 [E-CANCEL](ac-orch-progress.md#e-cancel)、[E-HANDOFF](ac-orch-progress.md#e-handoff)、[E-START](ac-orch-progress.md#e-start)、[E-RESERVE](ac-orch-progress.md#e-reserve)、[E-KERNEL](ac-orch-progress.md#e-kernel)、[E-CONTROL](ac-orch-progress.md#e-control)、[E-RESUME](ac-orch-progress.md#e-resume)。

## 历史接续摘要（2026-12-14 核对）

核对基线为 `origin/develop` 的 `48c0911`（1.6.3 发布后），当前工作分支 `feature/product-design-ui-redesign`；2026-12-15 新增驾驶舱「需要你」工作台（见下节）。以下是当前接续状态；后面的日期小节保留各次工作的当时证据，旧缺口以本摘要及「下一步」为准。

| 方向 | 已确认进度 | 剩余条件 |
| --- | --- | --- |
| UI-01 / UI-02 需要你工作台 | Host 投影新增只读 `attention` 分项；`inbox` blocking 工单带 `goalId`；驾驶舱目标表上方按目标分组展示待办，点开直达 AC 行/工作流节点/工单抽屉；中英文案与 390px 隔离实例实测；已推送分支（PR #230） | 工单级 blocking 归组尚未在含真实 blocking 工单的样本上做浏览器走查；未发布 |
| UI-04 目标句子双语 | `projection.nextAction` / `needsHumanReason` 与 `activity[].textI18n` 保持中文原文并输出稳定 code twin（580 Host codes）；驾驶舱按语言渲染，未知 code 回退；英文隔离浏览器实测 | `inbox` 标题摘要与其余 Host 中文程序说明仍待收口 |
| UI-05 设置保存前生效预览 | dirty 设置组与高风险确认显示影响行（负载/目标/开关/路由/通知等），纯函数可测，隔离浏览器实测 | 配置模型尚无预算/试点/岗位字段，相应预览行未生成 |
| UI-01 / UI-04 审阅与决定 | 目标工作区、候选/契约绑定人工 AC、持久回执、结果未知核对已接线；隔离样本曾走通换版与 AC 确认。本日另在真实 C1 归档物料的隔离载体提交了候选确认，落盘与 UI 回读一致 | 这次 C1 载体缺规格，写后 AC 为 0/0；没有完成新一轮真实业务逐 AC 验收，也未验证决定回滚入口 |
| UI-02 协作与动效 | 完整目标任务、阶段/成员分组、当前持单与历史分离已实现；多卡交叉遮挡已用 160ms 原地淡入降级，真实浏览器核实多卡零飞行副本；单卡保留 650ms 飞行 | 单卡飞行未补真实浏览器采样；岗位实例、交接方向和动态计划仍缺权威实体/事件，不能宣称完整协同通过 |
| UI-03 读取与活动 | 读取时间/最近有效推进分开，快照变化显示「状态已更新」，缓存读取失败有可见提示与重试，中英/390px/reduced-motion 已实测 | 目标行尚未联动 Host 停滞提示；跨阶段真实事件流与大规模负载未验 |
| UI-04 双语与宿主 | 明暗主题、英文人工审阅表单已实测；Host 的 19 条原因 code 与原文双发，客户端按 code 翻译并回退 | 其余程序原因、交付/投递错误与读盘原文尚未全面编码 |
| UI-05 成员/设置与设计归档 | 成员页当前任务/参与目标及目标跳转已有实现与渲染夹具；`DESIGN.md` 和 sidecar 已同步当前动效、读取健康与保守台账显示 | 成员配置到实际 Run、配置保存到生效与历史快照的完整联合业务验收未关闭，不能将设计归档等同于 UI-05 全部交付 |
| 真实 C1 材料复验 | 归档目标/工单/候选差异及台账保守显示已在隔离 Host 查看；候选确认写路径另行落盘实测 | 原始 `workflow/G-000002/records` 未归档、候选 `e8ce7f5` Git 对象不可读；归档候选身份不同的展示不能合并宣称同一精确候选已验收 |

以下远端状态是 2026-12-14 的历史记录；1.6.2/1.6.3 已发布并回并 `develop`，本轮新改动尚未推送。

远端状态：上述 `0603d94` 的推送 CI 与 PR CI 均已完成，Node 22/24 全部成功（[推送 CI](https://github.com/mystic7c/dsh-superagent-panel/actions/runs/49220347908)、[PR CI](https://github.com/mystic7c/dsh-superagent-panel/actions/runs/49220352453)）；auto-pr 成功。[草稿 PR #175](https://github.com/mystic7c/dsh-superagent-panel/pull/175) 仍 OPEN、base 为 `develop`，未合并。这里记录核对时的代码版本，不预先宣称后续文档提交的 CI 通过。历史各轮 gates 数字只适用于各自记录的版本；CI、本地检查、材料回放、隔离写入和真实业务验收分别记账。未发布、未安装 Desktop；59 条 AC 的汇总分类保持原台账口径。

## 已完成与待验证

### 2026-12-15 协同全自动推进闭环（自动启动 → 自动组队/派单 → 实例执行 → 自动唤醒/收口）

- 目标与范围：让真实项目目标在显式开启策略后可无人值守自动推进：创建协同即自动运行协调者模型生成初始计划并按显式策略采用，采纳后自动把就绪任务转成真实 Ticket 并按执行器配置派发；成员 Ticket 按实例冻结有效执行说明/后端/模型运行；工单状态回写计划任务并自动推进后继；任务事件自动唤醒并运行协调者，结论按策略自动验收关闭。默认策略仍保持人工确认（不破坏既有产品默认观察原则）。
- 修改点：`lib/live/coordination.js` 策略新增 `autoStart`/`autoRun`/`autoDispatch`/`autoAcceptConclusion` 与 `autoAdopt:['initial']`（显式授权）；`lib/live/engine.js` createCollaboration 自动启动，proposePlan 按策略自动采用 initial/ordinary，adopt 后自动派发，`collaborationTick` 工单状态同步/自动派发/自动唤醒/自动验收，`goalTick` 与派发完成回调驱动 tick；Ticket 写入 `collaboration` 实例/计划/任务元数据与交付类型；`lib/live/executor.js` 以成员实例有效说明构造虚拟 Bot（prompt/backend/model/职责/规范/交付/数据范围进入 worker brief），执行前校协同 token 预算、执行后回写 usage；`client/src/coordination.js` 增加自动推进策略开关并重建客户端产物。
- 验证：`node --test lib/live/*.test.js` 2004/2004（新增全自动策略 3 项与执行器虚拟 Bot/预算 2 项测试，含全自动闭环测试）；`node --test scripts/release.test.mjs` 12/12；`node scripts/render-check.mjs` 691 项通过、1 项既有跳过、0 失败；`node scripts/check-keys.mjs`（1863 literal / 1239 shared / 2637 page-local / 677 Host reason codes）；`node --check index.js`、`npm run types`、`npm run check:js`、`node scripts/build-client.mjs --check`、proto parity/coverage/values、check:states、check:routes、check:docs 通过；`node scripts/isolated-verify.mjs` PASS（Chrome headless，console 0 错误）；`node scripts/gates.mjs` 14/14 通过（251.3 秒）。
- 未决与风险：全自动闭环在本机通过注入协调者 worker + 真实 Engine/执行器代码路径（fake executeTicket 回写 ticket 状态、真实 executor 虚拟 Bot 与预算测试）验证；隔离实例未配置真实模型密钥，所以**未用真实 DSH 模型跑过完整真实项目目标**。真实项目首次全自动运行需要：在目标仓库/隔离或桌面 DSH 配好可用模型、executor.enabled/autoRun/allowPush/allowMerge、Bot/闸门/GitHub 凭据与非人工 AC；人工 AC、闸门超时、预算/轮次上限、失败仍会按设计停车。虚拟 Bot 不持久化到 Bot 库，仅随 Ticket 的实例元数据生效；跨后端真实协同验收仍未关闭。
- 下一步：在真实 DSH 桌面/隔离实例配置模型与仓库后创建全自动协同（或开启目标自主推进），观察第一轮并在停车点核对；按真实运行结果继续收口。

### 2026-12-15 协调者执行、工单桥接与采纳恢复（没把握项收口）

- 目标与范围：解决上一轮复盘列出的四类不确定项：协调者只有面板/API 驱动没有 worker Run；计划任务不接真实 Ticket/Run；`roles.json` 与 `coordination.json` 跨存储采纳无事务恢复；成员交流/结论包/预算语义偏浅。不改变桌面端 profile，仍在隔离随机端口实例验证。
- 修改点：新增 `lib/live/coordination-run.js`（协调者 brief 与 plan/note/conclusion JSON 解析）；`lib/live/engine.js` 新增 `coordinator.run`（唤醒中运行协调者 worker、记录 Run 与 token 用量、计划提案/结论包入账、失败重排队 `coordinator.run-failed` 事件）、`task.dispatch`（就绪任务经 `injectTicket` 转真实 Ticket 并关联计划/实例任务，执行器启用且未暂停时自动 `autoExecute`，否则返回未派发原因）、`message.resolve`；计划采纳加持久 `adoption` 日志与加载时 `recoverCoordinatorAdoptions()` 幂等恢复，计划修订保留既有 `ticketId`；`lib/live/roles.js` 实例/任务 `idempotencyKey` 去重与 `run.record`；`lib/live/coordination.js` adoption 日志/预算用量、消息 `seq/status/replyTo/clientId` 幂等与解决、结论包扩展字段、`ticketId` 更新；`client/src/coordination.js` 新增「由模型处理」「转为工单」「查看工单」「标记已解决」与结论包扩展字段；`client/src/i18n.js` 补错误词条并重建客户端产物；补单测/API/渲染断言与文档。
- 验证：`node --test lib/live/*.test.js` 1999/1999（含新增 `lib/live/coordination.test.js` 8 项、API 路由扩展与 parser 测试）；`node --test scripts/release.test.mjs` 12/12；`node scripts/render-check.mjs` 690 项通过、1 项既有跳过、0 失败（含转为工单/标记已解决/结论扩展字段断言）；`node scripts/check-keys.mjs`（1858 literal / 1238 shared / 2632 page-local / 676 Host reason codes）；`node --check index.js`、`npm run types`、`npm run check:js`、`node scripts/build-client.mjs --check`、proto parity/coverage/values、check:states、check:routes、check:docs 通过；`node scripts/isolated-verify.mjs` PASS（Chrome headless，console 0 错误）；`node scripts/gates.mjs` 14/14 通过（251.3 秒）。
- 真实浏览器分支走查（2026-12-15）：ego-browser 在独立随机端口 DSH（临时 `DSH_HOME`/state，profile `ego-UncXC9`）走通：新建协同并开启普通只读自动采用 → 初始计划采纳 → 修订新增只读任务自动采用为 r2 → 新增新岗位草案与任务、以受保护变更提出并整份采纳为 r3（新岗位 `R-000001` 启用，创建风险登记实例）→ 就绪任务「转为工单」生成真实 Ticket `tkt_…` 并显示 queued（执行器未启用，未派发）→ 暂停/恢复协同、标记协调者不可用/恢复 → 提交提问并「标记已解决」；API 回读策略、任务/实例、新岗位与已解决消息一致。截图 `verification/coordinator-ego-branches.png`（gitignore）。走查中另发现并修复：计划修订会丢失既有任务工单链接（已保留 `ticketId` 并补测试）。
- 未决与风险：本机隔离实例未配置模型密钥，`coordinator.run` 通过注入 worker 单测覆盖（brief 组装、计划/失败/预算路径），**真实模型输出质量与跨后端协同验收仍未验证**；`task.dispatch` 创建的 Ticket 仍由现有执行器 Bot 路由执行，成员的岗位/实例上下文以正文与关联任务追踪，尚未强制由该实例自身后端/模型运行；token 预算已记入协同台账，但尚未与执行器统一并发槽/用量结算打通；成员交流有 clientId 幂等与解决状态，尚无传输层乱序/投递重试；完整 59 条 AC-ORCH 真实验收未关闭。
- 下一步：在隔离实例配置模型后真实验证 `coordinator.run` 的计划/结论质量；将 Ticket 派发绑定到实例后端/模型并接入执行器统一预算；补真实跨后端协同样本。

### 2026-12-15 协同单元与专职协调者功能（产品设计 §3.3/§4.2/§5.3/§6；AC-ORCH-053/054/057/058）

- 目标与范围：在岗位定义/实例之上补齐协调者功能：协同单元、专职协调者实例、初始团队与计划提案/整份采纳、计划修订（普通只读调整可显式授权自动采用，受保护变化等待人工）、任务依赖与状态推进、事件队列合并/受控唤醒/暂停/预算、成员直接交流与建议、协调者不可用/替换交接、计划内按需岗位草案与重复内容复用、结论包与收口。不扩双语架构与预算模型，不接真实 Agent Run 上下文注入或独立编排内核。
- 修改点：新增 `lib/live/coordination.js`（`<stateDir>/coordination.json`，原子写入、坏文件拒绝覆盖）：协同（同一目标仅一个活跃协同）、计划/修订/采纳/拒绝/替代、任务 DAG 校验（自依赖/缺依赖/成环）、事件队列（mergeKey 合并并保留来源与次数）、受控唤醒（无待处理事件、空闲/单并发/暂停/预算/自动唤醒策略）、成员建议（增援/退出/替换）、成员直接交流（观察/提问/回答/冲突/说明，关联任务，不经过协调者转发）、协调者不可用/替换交接与唤醒任务记录、结论包（未收尾任务拦截、已确认/反证/未决/证据引用与验收收口）。`lib/live/engine.js` 接入 CoordinationStore 与协同动作：默认内置协调岗创建并激活协调者实例、绑定协同作用域；计划校验岗位版本/实例作用域、职责隔离（协调岗/协调者不承接同协同执行任务）、既有任务不能直接换岗/改派、新岗位草案随计划发布与重复内容复用、采纳时创建/复用成员实例与任务并校验移除活跃任务、任务完成/停止自动就绪等待中的后继并入队事件、唤醒创建协调者任务、协调者替换前核对在飞任务/Run 并生成交接卡；`lib/live/roles.js` 继任实例可延续协同作用域；`index.js` 新增 `engine/collaborations`、`engine/collaboration/:id`、`engine/collaboration/:id/action` 路由；`client/src/coordination.js` 新增成员页「协同」视图（协同列表/详情、协调者卡片与不可用/恢复/替换、协调策略、当前计划与任务状态/依赖、待采纳计划采纳/拒绝、计划编辑器含初始团队预填/修订/新岗位草案、事件与唤醒/完成唤醒、成员直接交流、成员建议处理、结论包提交/验收/退回）；`client/src/members.js` 成员页改为实例/岗位库/协同/旧 Bot/会话五个子页签；`client/src/live-model.js`、`client/src/i18n.js`（补 `coordination.*` 与 `roles.coordinator-not-executor` 中英词条）、`client/src/style.js` 同步并重建 `client/index.js` 与 source map；`docs/pages.md`、`docs/ac-orch-progress.md`（053/054/057/058 调整为部分实现/自动化已验并新增 E-COORD）、`tsconfig.check.json`、`changelog.d/feat-coordinator.md` 同步。
- 验证：`node --test lib/live/*.test.js` 1995/1995（含新增 `lib/live/coordination.test.js` 4 项与 API 路由测试）；`node --test scripts/release.test.mjs` 12/12；`node scripts/render-check.mjs` 687 项通过、1 项既有跳过、0 失败（含协同列表/协调者/计划采纳/计划编辑器预填/新岗位草案/唤醒/协调者替换/成员建议/直接交流/结论包断言）；`node scripts/check-keys.mjs`（1844 literal / 1230 shared / 2606 page-local / 668 Host reason codes）；`node --check index.js`、`npm run types`、`npm run check:js`、`node scripts/build-client.mjs --check`、proto parity/coverage/values、check:states、check:routes、check:docs 通过；`node scripts/isolated-verify.mjs` PASS（真实隔离 DSH + Chrome headless，console 0 错误）；`node scripts/gates.mjs` 14/14 通过（250.2 秒）。
- 真实浏览器走查（2026-12-15）：用 ego-browser 在独立随机端口 DSH（临时 `DSH_HOME` + 独立 `DSH_SUPERAGENT_STATE_DIR`，profile `ego-…`）走通「成员 → 协同」：新建协同 → 起草/提出/整份采纳初始计划 → 任务完成自动就绪后继 → 唤醒/完成唤醒 → 替换协调者交接 → 成员直接交流 → 建议接受 → 结论包提交/验收关闭；API 回读状态一致，截图 `verification/coordinator-ego-walkthrough.png`（gitignore）。走查期间发现并修复计划任务 `waiting` 状态缺失及已处理建议/关闭协同后待处理事件未收敛，见 `changelog.d/fix-coordinator-plan-status-events.md`。
- 未决与风险：协调者动作当前由面板/API 驱动（计划提案、唤醒处理、结论提交），尚未把协调者实例真正接入 DSH worker 让模型在唤醒中自动生成计划/结论；唤醒预算仅按协同 wakeup 次数计，未并入执行器统一并发槽位与 token 用量结算；成员直接交流为协同内持久记录，尚无已读/已解决语义、乱序与投递重试；已采纳任务只同步任务状态与依赖就绪，未把计划任务自动转成真实 Ticket/Run；跨后端真实多成员协同与完整 AC-ORCH 真实验收未关闭；分支 `feature/roles-instances`（PR #232）尚未合并、未发布、桌面端仍为 1.7.0。
- 下一步：PR 评审合并后按真实目标走查「成员 → 协同」；后续把协调者计划/唤醒/结论接到 worker 执行与统一并发/预算结算，再接真实跨后端协同验收。

### 2026-12-15 岗位定义（版本化）与 Agent 实例实体及成员页界面（产品设计 §2.3–2.5）

- 目标与范围：实现产品设计中的「岗位定义（版本化）」与「Agent 实例」实体与成员页界面；保留旧 Bot / 会话作为迁移来源，不改既有执行器派单路径。
- 修改点：新增 `lib/live/roles.js`（`<stateDir>/roles.json` 原子持久化）：内置协调/调查/审阅只读岗位、`user/coordination/legacy-bot` 来源、不可变版本、草案/发布与 `expectedVersion` 并发冲突、32 个启用自定义岗位上限与草案上限、重复岗位复用提示与相似岗位建议、停用/恢复/移除影响（在用实例/在飞/等待任务/替代岗位）、旧 Bot 映射；Agent 实例固定岗位版本与目标/协同作用域、冻结有效执行说明、同岗多实例、任务（标题/状态/等待原因/工单关联/证据）、Run 富化、身份时间线、退出、替换继任（含跨岗位改派与交接卡）。`lib/live/engine.js` 接入 RoleStore、`rolesView/roleDetail/createRole/...`、`instancesView/instanceDetail/createInstance/instanceAction`、目标/工单作用域校验与只读 Run 关联；`index.js` 新增 `engine/roles`、`engine/role/:id/*`、`engine/instances`、`engine/instance/:id/*` 路由；`client/src/roles.js` 实现岗位库（列表/筛选/新建/复制/编辑/版本历史/差异与影响预览/停用移除影响确认/旧 Bot 导入）与实例（目标-岗位-状态筛选/新建/详情/任务增改/有效执行说明/替换交接/退出/Run 与工单跳转/时间线），`client/src/members.js` 成员页改为实例/岗位库/旧 Bot/会话四子页签，`client/src/live-model.js` 增动作，`client/src/i18n.js` 补 26 个 `roles.*` 词条，`client/src/style.js` 补样式，重建 `client/index.js` 与 source map；`docs/pages.md`、`changelog.d/feat-roles-instances.md` 同步。
- 验证：`node --test lib/live/*.test.js` 1990/1990（新增 roles 单测 13 项 + API 路由测试）；`node --test scripts/release.test.mjs` 12/12；`node scripts/render-check.mjs` 677 项通过、1 项既有跳过、0 失败；`node scripts/check-keys.mjs`（1691 literal / 1182 shared / 2389 page-local / 620 Host reason codes）；`npm run types`、`npm run check:js`、`node scripts/build-client.mjs --check` 通过；`node scripts/isolated-verify.mjs` PASS；`node scripts/gates.mjs` 14/14 通过（243.0 秒）。
- 未决与风险：实体与成员页界面已落地并覆盖单测/API/渲染；尚未把独立编排内核的完整计划采纳、跨后端调度、自动消息唤醒接入实例执行（A0/C1-B/C 后续），实例与现有工单/Run 通过任务关联做只读富化，不改变现有执行器选 Bot 与运行路径。
- 下一步：并入主线后按真实目标走查岗位库/实例页；后续把实例接入计划采纳与调度入口。

### 2026-12-15 目标级自主推进（自开发闭环）

- 目标与范围：让新建目标显式开启「自主推进」后，无需逐节点点击即可从未知规格/已有规格推进到合入、验收并完成自开发工作流闭环；不扩双语范围、不改预算模型。
- 修改点：`lib/live/goals.js` 新增目标级 `autonomy` 字段、`confirmWorkflowScope`（带审计的契约范围确认，不伪造 target、规格漂移拒绝）、`bindWorkflowCandidate` 的 `auto/reason` 记录、`setAutonomy`、`actionsOf` 增加 `goal.resume`、自举规格合入后同一目标 `workflowAttachPending` 自动初始化并挂接工作流；`lib/live/workflow-run.js` 在自主目标上自动确认契约范围、实施冻结候选后自动绑定 target、复核/闸门通过后为非人工 AC 写 judge 验证记录（证据为落盘摘要工件，人工 AC 仍停等人）、`pr-ready` 在显式暂停自主推进时跳过自动合并、复核 brief 要求逐条核对 AC；`lib/live/engine.js` 新增 `autonomyPreflight`（仓库/工作流/规格/执行器/推送/合并/重试/Bot/闸门/GitHub 凭据），`goalDraft` 返回 `preflight`，`openGoal` 与 `goal.autonomy` 对阻断项拒绝，自主自举目标开目标即自动建并派发起草工单，`spec.draft` 自动派发与 `autoAdvanceGoalTickets` 尊重自主开关，新增 `goal.resume` 动作；`client/src/cockpit.js` 新增新建目标自主推进开关、预检清单、驱动条（进度/当前等待节点/暂停恢复）、停驶页恢复目标，目标轮询改为 15 秒；`client/src/i18n.js` 补新错误与活动词条；`client/src/style.js` 新增样式；重建 `client/index.js` 与 source map。
- 验证：`node --test lib/live/*.test.js` 1976/1976（新增 `lib/live/autonomy.test.js` 9 项）；`node --test scripts/release.test.mjs` 12/12；`node scripts/render-check.mjs` 668 项通过、1 项既有跳过、0 失败；`node scripts/check-keys.mjs`（1545 literal / 1156 shared / 2219 page-local / 594 Host reason codes）；`node --check index.js`、`npm run types`、`npm run check:js`、`node scripts/build-client.mjs --check`；`node scripts/isolated-verify.mjs` PASS（真实隔离 DSH + Chrome headless，console 0 错误）；`node scripts/gates.mjs` 14/14（239.1 秒）。本机 `live.json` 针对 `dsh-superagent-panel` 的预检按当前配置为 ready（executor/push/merge/Bot/6 闸门/GitHub 凭据通过，整表 54 AC 含 2 条人工 AC 提醒）。
- 未决与风险：自主 AC 验证用独立复核 + 工程闸门摘要的 judge 记录覆盖非人工 AC，人工 AC 仍会停在验证节点等人确认；没有在真实 GitHub 仓库上跑完一整条自动目标（仅单测/控制器模拟与隔离 UI 挂载），明早首次实际自开发目标应在面板旁观察首轮；规格变化、业务歧义、上限与失败仍会停下；旧目标无 `autonomy` 字段保持原行为。
- 下一步：发布并安装新版后，用 `docs/specs/use-cases` 中纯单测 AC 的 UC 范围创建目标并开启自主推进，先观察一轮真实闭环。

### 2026-12-15 目标执行闭环修复（G-000021 执行反馈）

- 目标与范围：修复 G-000021 起草工单执行中暴露的规格解析、探测来源、目标完成判定、起草工单复用/派发与目标自动推进问题；不改既有权限、人工 AC、工作流契约与外部平台写入口。
- 修改点：`lib/live/specs.js` 默认编号规则支持多段编号、六列数据行按实际列数报错、探测改读 `origin/<baseBranch>` 已提交树并按 ref sha 缓存；`lib/live/engine.js` 的 `spec.draft` 正文列全部缺口/编号规则/六列要求，复用排除 `deploy-pending`/`deploy-failed`，`autoRun` 时自动派发起草工单；新增 15 秒调度中的 `autoAdvanceGoalTickets`（自动放行非超时失败闸门、CI 失败修订重跑、解除核对预算停放、自动验收，均有次数上限并记入工单 `autoAdvance`）；`lib/live/goals.js` 在规格自举或 parse-error 时不再被起草工单合并/部署判为完成，交付型结论使用独立活动文案与下一步文案；`client/src/cockpit.js` 恢复自举卡起草工单入口，`client/src/i18n.js` 补 `goals.activity.verdict-delivery` / `goals.next.done-delivery`；重建 `client/index.js` 与 source map。
- 验证：`node --test lib/live/*.test.js` 1967/1967；`node --test scripts/release.test.mjs` 12/12；`node scripts/check-keys.mjs`（1530 literal / 1144 shared / 2201 page-local / 582 Host reason codes）；`node --check index.js`、`npm run types`、`npm run check:js`、`node scripts/build-client.mjs --check`；`node scripts/render-check.mjs` 665 项通过、1 项既有跳过、0 失败；`node scripts/gates.mjs` 14/14 通过（237.6 秒）。
- 未决与风险：自动推进仍受 `executor.autoRun`/`allowPush` 开关约束且每步有上限，用尽后停下等人；闸门超时不自动放行；真实 `origin/<baseBranch>` 探测依赖本机已有该远端 ref（常规由核对合并时的 `git fetch` 更新）；历史已完成的 G-000021 记录不回改。
- 下一步：在隔离 dev 实例上用含破损规格的仓库复核探测与自举工单派发，再在真实目标上观察一次目标自动推进的闸门/CI/核对/验收记录。

### 2026-12-15 设置保存前生效预览（UI-05）

- 目标与范围：产品设计 §4.7 的保存前预览；不改 Host 写入契约，只在设置页基于现有读模型汇总影响范围。
- 修改点：`client/src/settings.js` 新增导出纯函数 `settingsImpactOf(group, draft, { data, goals })`，按 patch 生成引擎、暂停接单/派发、执行器/自动执行/推送/合并、轮询间隔、监听群/发送者规则、Worker 路由、评估模型、通知的影响行，并列出在跑/排队/等待人工工单与进行中/排队目标；设置页 dirty 时显示「生效预览」面板，高风险确认块在变更清单后并列预览；`client/src/i18n.js` 新增 22 条 `st.impact*` 中英词条；`client/src/style.js` 新增 `.sa-impact` 样式；重建 `client/index.js` 与 source map。
- 验证：`node scripts/render-check.mjs` 663 项通过、1 项既有跳过、0 失败（含纯函数影响行与 dirty 设置页/高风险确认 DOM 断言）；`node scripts/check-keys.mjs` 通过（1530 literal / 1142 shared / 2201 page-local / 580 Host reason codes）；`node scripts/gates.mjs` 14/14（236.2 秒）通过；`npm run types`、`npm run check:js` 通过（已补 `settingsImpactOf` JSDoc 类型）。
- 隔离浏览器实测：独立状态实例打开「设置 → 运行」，切换自动执行开关后出现「生效预览」：列出开启自动执行影响、当前负载（在跑 0 / 排队 2 / 等待人工 1）、现有目标（进行中 1 / 排队 0）与通用不改写说明；截图在 `verification/ui-ux-2026-12-15/settings-impact.png`。
- 未决与风险：当前配置模型没有预算上限/试点/岗位实例字段，相应 §4.7 预览行未生成；仓库编辑保留字段级 diff，未另加影响列表。
- 下一步：按需把预览扩展到仓库停用/回滚快照，或继续 `inbox` 程序文案双语化。

### 2026-12-15 目标活动台账双语 twin（UI-04 续）

- 目标与范围：UI-04 双语续片，目标群内动态 `activity[].text` 保留中文原文并写入稳定 `textI18n`；历史无 twin 的活动与人工纠偏原文按回退显示。
- 修改点：`lib/live/goals.js` 的 `addActivity` 持久化 `{code, values?}` twin，打开/排队/手动开始/停止（默认备注才有 twin）/规格就绪与合入/规格变化/解阻/限额/关联工单/验收/完成/自动开始等直接写入活动带 code，`project()` 透出 `textI18n`；`lib/live/engine.js` 的 `spec.ask`/`spec.nudge`、起草工单、请求停止子工单、群内「收到」写入 `engine.activity.*` twin；`client/src/cockpit.js` 的 `ActivityBlock` 用 `codedText` 渲染，`client/src/i18n.js` 新增 26 条 `goals.activity.*` / `engine.activity.*` 中英词条；重建 `client/index.js` 与 source map。
- 验证：`node --test lib/live/*.test.js` 1955/1955（含 `lib/live/goals-i18n.test.js` 12 项）；`node --test scripts/release.test.mjs` 12/12；`node scripts/render-check.mjs` 657 项通过、1 项既有跳过、0 失败；`node scripts/check-keys.mjs` 通过（1528 literal / 1142 shared / 2179 page-local / 580 Host reason codes，662 静态 twin 出现）；`node scripts/gates.mjs` 14/14（236.3 秒）。
- 隔离浏览器实测：英文实例状态加入带 twin 的活动条目后，群内动态显示 `Ticket tkt_i18n linked.`、`Goal completed: accepted, and every scoped AC has passing evidence.`；旧活动（无 twin）保持原文回退中文。截图在 `verification/ui-ux-2026-12-15/activity-en.png`。
- 未决与风险：`inbox` 标题/摘要、其余 `goalError` 与状态投影中文说明尚未接入 twin；历史活动只在写入时带 twin，旧记录不补造。
- 下一步：继续收口 `inbox` 程序文案与设置生效预览等 UI-05 设计项。

### 2026-12-15 目标投影 nextAction / needsHumanReason 双语 twin（UI-04）

- 目标与范围：UI-04 双语，把目标投影里的下一步与「需要你」原因从仅中文改为中文原文 + `{code, values}` twin；不改 `needsHuman` / `needsHumanKind` 口径。
- 修改点：`lib/live/goals.js` 新增 `nextActionI18nOf` / `needReasonI18nOf` 与工作流节点 `taskRole` 细分 code，`project()` 同时输出 `nextActionI18n` 与 `needsHumanReasonI18n`；`client/src/i18n.js` 的 `reason` 组新增 51 条 `goals.next.*` / `goals.reason.*` 中英词条；`client/src/cockpit.js` 用 `codedText` 消费（目标表紧凑态下一步、工作区下一步/横幅/停止说明、人工 AC 空态、通用待办项），未知 code 回退 Host 原文；重建 `client/index.js` 与 source map。
- 验证：`node --test lib/live/*.test.js` 1953/1953（含新增 `lib/live/goals-i18n.test.js` 10 项）；`node --test scripts/release.test.mjs` 12/12；`node scripts/render-check.mjs` 657 项通过、1 项既有跳过、0 失败（含中文 twin、英文切换与未知 code 回退断言）；`node scripts/check-keys.mjs` 通过（1528 literal / 1116 shared / 2179 page-local / 554 Host reason codes，636 静态 twin 出现）；`node scripts/gates.mjs` 14/14（236.2 秒）通过。
- 隔离浏览器实测：临时把 `/tmp/dsh-en-home` 的 `locale.preference` 改为 `en` 并恢复，状态复制自 UI-03 样本；真实浏览器打开 G-000001 工作区，下一步与横幅显示 `Workflow node verify-acs is waiting for a human decision: handle it in the verification ledger to continue.`，无中文字符残留；返回列表后的待办板为英文标签。截图在 `verification/ui-ux-2026-12-15/goal-en.png`、`needs-board-en.png`（gitignore）。
- 未决与风险：目标活动台账 `activity[].text`、`inbox` 标题/摘要、其余 `goalError` 与状态说明等 Host 中文文本仍按原文显示（不在本切片范围）；本轮内容待提交/推送。
- 下一步：按同一 `<field>I18n` 约定继续收口活动台账与 `inbox` 程序文案，或在真实 blocking 工单样本上补浏览器走查。

### 2026-12-15 驾驶舱「需要你」工作台（UI-01/UI-02）

按产品设计 §4.1.1/§4.4/§4.5 与 UI 规格 P1，把原先把待办藏进目标筛选与顶栏计数的做法改为驾驶舱目标表上方的分项待办板。

- 目标与范围：工单 `ui-needs-workbench`（changelog.d），UI-01 工作台与 UI-02 协作/任务监督；不新增权限、不改 `needsHuman` 判定。
- 修改点：`lib/live/goals.js` 的 `project()` 新增只读 `attention` 数组（按稳定 id 展开人工 AC、等待人的工作流节点、验证台账读问题、规格缺口/漂移、仓库缺失、限额、停止与未知原因兜底），并给工作流节点投影补 `updatedAt`；`lib/live/engine.js` 的 `deriveInboxItems` 在带 `goalId` 的工单 `refs` 透出 `goalId`；`client/src/cockpit.js`/`style.js` 新增按目标分组的 `NeedsBoard`（阻塞范围、候选/修订、AC/工单与等待时间；点开目标类待办进入工作区并聚焦对应 AC 行或节点，工单类待办打开工单抽屉；旧 Host 无 `attention` 时按 `needsHumanKind` 回退；`inbox` 读取失败有提示与重试；中英双语文案），重建 `client/index.js` 与 source map。
- 验证：`node --test lib/live/*.test.js` 1943/1943 通过（新增 `lib/live/goals-attention.test.js` 5 项与 `api.test.js` inbox goalId 用例）；`node --test scripts/release.test.mjs` 12/12；`node scripts/render-check.mjs` 654 项通过、1 项既有跳过、0 失败（新增待办板分组、点击聚焦、旧 Host 回退、Host `attention` 渲染与英文标签断言）；`node --check index.js`、`node scripts/build-client.mjs --check`、`node scripts/check-keys.mjs`（1528 literal / 2179 page-local / 503 Host reason codes）、`npm run types`、`npm run check:js` 与全套 `node scripts/gates.mjs` 14/14（236.2 秒）通过。
- 隔离浏览器实测：`DSH_HOME=/tmp/dsh-en-home`（profile `dev` 软链工作树）、`DSH_SUPERAGENT_STATE_DIR=/tmp/dsh-attention-check/state`（复制自 UI-03 样本），随机端口实例。待办板显示 `G-000001` 的 `verify-acs` 工作流节点待办；点击后目标工作区打开、`focusInsideRow=true`（焦点落在“重试节点”按钮）；1280px 与 390px 无页面横向溢出（390px 下待办项换行、`scrollWidth=390`）。截图在 `verification/ui-ux-2026-12-15/needs-board-1280.png`、`needs-board-390.png`、`needs-node-focus.png`（gitignore）。
- 未决与风险：工单级 blocking 归组的浏览器走查样本尚未含真实 blocking 工单（由 `api.test.js` 与 render 断言覆盖）；已停止目标仍归「已停止」筛选，不在待办板重复；本工作台已随 `c7feb51` 提交并推送（PR #230），`832e3ea` 撤销同一提交中误入的试改并保留本工作台；未发布、未安装 Desktop。
- 下一步：在含真实 blocking 工单的状态上做一次隔离开放走查，再按交付流程提交/推送并更新后续 UI 切片。

### 2026-12-14 真实 C1 材料复验（G-000002 候选与台账）

拿到真实 C1 复验授权后核对活状态：该次实测时 `~/.dsh/superagent` 没有 `goals.json` 与 `workflow/`，G-000002 与候选只存在于 `verification/c1-retest-2026-12-11/` 的归档原件，原 Run 结果目录 `/tmp/superagent-c1-retest.*` 也已清理。因此复验的对象是**真实 C1 材料**（数据真实、载体是隔离状态目录），不是一次新的真实执行。

- 把 `final-goal-open.json`、`current-ledger.json`、`first-real-candidate.json` 装进 `/tmp/dsh-c1-replay/state`（fixture 骨架 + 真实台账，清掉未归档的 `recordRefs` 让台账可读），独立 `DSH_HOME` 起实例，只读复核新 UI。
- 台账：真实 `AC-C1DELIVERY-01..05` 与标题、模板 `change` v3、节点 delivery/gates/testing、终点 `pr-ready`、候选 `cand_4d835131806e0392`、计数「AC 通过 5、例外 0」都按真实值显示；原件缺失的 AC 行显示「未验证 / 没有验证记录」，台账不一致时显示「验证台账待恢复」，不冒充通过。
- 候选差异：点「审阅候选差异」打开真实改动（2 个文件 · +17 −1，候选 `cand_7cc67ee1433a0ab9` · `90d4b34cc0`，基线 `9dde5432`），内容就是真实 `docs/delivery.md` 与 changelog 的修改。
- 工单抽屉：`tkt_8bf445bf938d4ea4` 显示闸门 `c1-delivery-ac` 未通过（退出码 1）、精确候选 `e8ce7f5` 修订 2、`local` 确认时间与真实工具调用。
- 边界：真实候选 commit `e8ce7f5` 的对象已被回收，差异只能核对归档文本；逐 AC 终局状态与原始验证记录未归档；本次只读回放未执行候选确认写入；后续隔离载体的写入结果见「人工决定写路径落盘实测」，未写真实生产状态。证据在 `verification/c1-replay-2026-12-14/`（gitignore）。

### 2026-12-14 UI-05 设计归档与实现同步

UI-05 的「更新 `DESIGN.md` 与生成 sidecar」补上此前落下的两项：动效一节改成实际实现（单卡 650ms FLIP、多卡同时换组 160ms 原地淡入、0 飞行副本，替换点在 `useBoardMotion` 多卡分支），并新增「状态与读取健康」与「验证台账保守显示」两段；`.impeccable/design.json` 同步新增 `Status tag (updated)`、`Read failed status` 两个组件与页头元信息规则，`generatedAt` 更新。成员页「现在在干什么 / 参与目标」与「从成员到任务」已由 `render-check.mjs` 的成员夹具覆盖，本轮只做了归档核对，没有改行为。

### 2026-12-14 人工决定写路径落盘实测

经用户授权后，在隔离实例上把「确认候选版本」真正提交了一次（载体：复制自真实 C1 归档物料的 `/tmp/dsh-c1-write`，DP 为 `DSH_HOME=/tmp/dsh-en-home`）。落盘回执 `dec_e8019ca4759e437b.json`：`decision=confirm`、`target=e8ce7f5`、`contractRevision=3`、`actor=local-operator/panel`、`at=2026-12-14T05:31:27.191Z`；`workflow/G-000002/state.json` 的 `contract.confirmedAt/confirmationRef/target` 同步更新，`goals.json` 哈希变化。UI 回读 `已确认 e8ce7f5（local）· 2026-12-14T05:31:27.191Z`，与落盘记录逐字一致。

为什么没在真实状态上落决定：该次实测未在真实 `/Users/mlamp/.dsh/superagent` 找到目标索引和工作流目录，可供本次决定的目标来自归档物料的复刻载体；不能仅凭配置文件没有 goals 键推断目标生命周期。载体仓库缺 `docs/specs/use-cases`，写入后契约重新解析出的 AC 列表为空、验收显示 0/0，这是载体缺规格文件而不是写路径失败。本次未验：C1 归档载体上的 AC 级人工决定、决定回滚入口。此前 UI-01 的隔离 G-000001 样本已有 `ac.confirm` 实测，两者不可混写为同一个 C1 验收结果。证据在 `verification/c1-write-2026-12-14/`（gitignore）。

### 2026-12-14 UI-03 读取时间与「状态已更新」

按产品设计 §11.4「UI-03 来源与活动」的下一片：把「面板读到了」与「真的推进了」分开，并把读取失败摆到明处。

- 顶栏（`client/src/shell.js` 的 `GlobalStatus`）：`engine/status` 读取失败且仍有缓存时显示 `读取失败 · 最后可信 HH:mm`（英文 `Read failed · last trusted`），保留「刷新状态」按钮与缓存内容；此前失败只藏在 `title`。
- 目标工作区（`client/src/cockpit.js`）：同一行分别写「读取于 HH:mm」（面板上次读到新目标数据的时间，只在 `engine/goals` 返回新文档对象时前进，轮询心搏不算）与「最后活动 …」（Host 的有效推进时钟）。
- 「状态已更新」（UI-03/UI-04 连续性）：轮询看到目标签名变化——`state`、`phase`、`lastActivityAt`、`progress`（通过数/总数/待人工/条件状态）或工单状态与节点——时显示 `状态已更新 · 刚刚`（`role=status` 常驻 live region，8 秒自清），不逐帧演出；切换目标不算更新。
- 断言在 `scripts/render-check.mjs`：失败顶栏的文案与重试按钮、真实变更后出现提示、目标行同时有「读取于」与「最后活动」。中英字典与构建产物已同步。
- 隔离实例真实浏览器核实（`DSH_HOME=/tmp/dsh-en-home`，状态 `/tmp/dsh-ui03-1214/state`）：中文 `读取于 11:48` / `状态已更新 · 刚刚`，英文 `Read 11:42` / `Updated · just now`；CDP 拦截 `*engine/status*` 等一个 30s 轮询后，中文 `读取失败 · 最后可信 11:49`、英文 `Read failed · last trusted 11:43`；390px 无横向溢出、`prefers-reduced-motion: reduce` 下提示为静态文本、重试按钮 `tabIndex=0`。证据在 `verification/ui-ux-2026-12-14/stage03-*`（gitignore）。
- 未做：Host 的 24h 停滞播报在客户端目标行联动、断连期间跨多个阶段的真实事件流（无事件源，只有快照）；停滞阈值仍在 Host，不在客户端另设。

### 2026-12-14 Host 原因双发稳定 code

补上人为英文界面里仍露中文的根因：Host 投影只下发中文字面量，客户端只能翻译字典键。没有换掉字符串契约，按可回退方式加码。

- Host 在 AC 原因、工作流节点原因/摘要、台账读问题上多带一个 `<field>I18n = {code, values}`，原文字段原样保留（日志、`.includes()`、旧客户端都不受影响）。共 19 条 code，AC 侧覆盖无记录/版本过期/规格摘要变化/AC 文本变化/目标过期/环境过期/人工 AC 需人验/冲突/失败/阻断/未执行/无结论/缺证据/原件不可读，工作流侧覆盖 AC 未收口/候选已确认/台账不可读/契约未确认。
- 客户端 `client/src/i18n.js` 新增 `codedText(t, text, i18n)`：有 twin 且字典命中就按 code 渲染，否则原样回退，绝不按中文字符串猜；`client/src/cockpit.js` 的人工 AC 行、台账 AC 行、节点摘要/原因、台账读问题四处改用该函数。
- 断言：`lib/live/verification.test.js` 校验每条 code 与中文原文并存与占位符取值，`lib/live/workflow-run.test.js` 校验 `workflow.ac-open` 与 `candidate-confirmed` 被持久化，`lib/live/goals.test.js` 校验读盘错误没有 code（保持原样）而计数式读问题有 `ledger.unreadable`；`scripts/render-check.mjs` 校验英文渲染、`{count}` 填充与未知 code 回退。
- 完整本地 gates 14/14（216.3 秒），渲染检查含新增的 4 条英文断言。隔离实例真实浏览器复核：G-000001 台账显示 `Candidate confirmed: candidate-ui-1213-final`、`AC verification has not settled (incomplete)`、4 条 `No verification record`，截图在 `verification/ui-ux-2026-12-14/reason-codes-en-ledger.png`（gitignore）。
- 仍未覆盖的原因族（工作流程序其余 `reason:`、交付持有、投递错误、读盘错误原文）记在 [UI 实施记录](plans/ui/implementation.md)未完成第 6 条，沿用同一加码约定即可。

### 2026-12-14 英语人工审阅表单复核与按钮文案

本次补齐“英语审阅表单逐字段视觉未实测”缺口；此后真实 C1 材料复验和 UI-03 快照读取切片已推进，当前边界见接续摘要。

- 隔离实例（独立 `DSH_HOME` + 独立状态目录，`Host locale preference=en`）打开 G-000001 的 AC-ORD-005 人工审阅表单：1500px 下标题/Goal/Candidate and contract/Decision effect/理由框/确认勾选/按钮全为英文，960px 宽两列；390px 单列、无横向溢出；理由与勾选齐备前提交按钮禁用。字段与尺寸记录在 `verification/ui-ux-2026-12-14/review-form-en-fields.json`。
- 复核发现人工 AC 行的按钮把结论词当按钮文案（小写 `passed` / `failed`），而同一字典键还供「{ac} reads as {result}」句式使用。已拆键：`ck.action.passed/failed` 改为 `Pass` / `Fail`，新增 `ck.confirm.result.passed/failed` 保持句式里的 `passed` / `failed`；构建产物同步。
- 当时发现的 Host 中文原因问题随后由 `e76d49c` 的 19 条稳定 code 部分修复；未覆盖原因族仍见 [UI 实施记录](plans/ui/implementation.md)未完成第 6 条。该旧记录不再表示全部原因尚未接双语。

### 2026-12-14 多卡同时换组改为原地淡入

本轮在 `feature/ui-ux-implementation` 从 `41e4929` 继续，处理上一轮独立动效审阅的唯一阻塞项“同时移动的卡片互相遮住局部状态文字”。

- 根因是空间飞行本身：飞行副本不透明、路径可能交叉，同时飞多张就会互相遮挡，任何缓动或时间参数都改不掉。按审阅给出的“不遮挡路径或安全降级”二选一，选降级：单卡移动仍是 650ms 可中断飞行，同帧两张以上移动改为在原地 160ms 淡入。
- `client/src/board-motion.js` 先收集本帧移动再分流；淡入随 `reset`、reduced-motion、卸载一起取消。`docs/ui-redesign.md` 动效表与 [UI 实施记录](plans/ui/implementation.md)同步记录降级条件与升级路径（真需要并行泳道位移飞行时，再做逐对路径相交检查）。构建产物 `client/index.js` 已同步。
- 新增 `lib/live/board-motion.test.js` 用例：两张同时移动只产生 opacity 淡入、不出现 `.sa-board-flight-layer`；随后单卡移动仍产生 `translate` 飞行；卸载取消全部动画。专项 2/2 通过。
- 完整本地 gates 14/14（215.8 秒）、Host 1811/1811、发布工具 12/12；渲染夹具跳过 1 项 UAT。代码与文档提交 `9310f5f` 已推送，远端 CI（Node 22/24）通过；[草稿 PR #175](https://github.com/mystic7c/dsh-superagent-panel/pull/175) 仍以 develop 为 base，未合并。
- 隔离实例（`scripts/dev.mjs`，独立状态目录）真实浏览器复核通过：G-000001 的 3 张卡按成员↔按阶段切换只产生 3 个 160ms opacity 动画，零 `.sa-board-flight` 副本、零 `.sa-board-flight-layer`，55ms 采样三张卡同在 0.46 不透明度且各在自己泳道。证据截图与探测输出在 `verification/ui-ux-2026-12-14/`（gitignore）。单卡飞行只有 DOM 层断言，未做真实浏览器采样；UI-02 整体仍不作为完整通过。

### 2026-12-13 UI-01 / UI-02 正式接线与 UI-04 加固

本轮在 `feature/ui-ux-implementation` 从 `42260cb`（已含 PR #173/#174）继续。实际前后端 Agent 为本会话 Codex。完整任务、字段核对、同一联合样本、证据范围与剩余项见 [UI 实施记录](plans/ui/implementation.md)。

- 已落地需要你优先、目标侧栏与宽工作区、会话内筛选记忆；人工 AC 审阅携带冻结契约/候选与请求 ID，换版保留理由并使旧确认失效，成功展示真实持久记录。
- 响应丢失后先读台账匹配本次请求，保留输入；明确拒绝保留表单。共享身份仍是服务端 `local-operator`，历史目标没有候选版本回执。
- Host 新增完整逐目标任务摘要，避免总队列最近 50 行造成漏单；协作、阶段/成员分组与未分配列使用同一去重任务集合。有实际 lifecycleStage 时使用其阶段，成员顺序不生成交接箭头。
- 卡片位置变化有可中断过渡层、稳定卡宽、焦点恢复、动态 reduced-motion 与清理。宿主主题 token 无条件映射，修复系统浅色/宿主手动深色时的黑字问题。
- 隔离 DSH + Ego 已走通 r2→r3 换版、重新核对与 AC-ORD-005 持久回执；泳道为明确标识的布局夹具。未做真实 Agent 协作、业务 UAT、Desktop 安装或发布。

首批实现 `0bb15f1` 已提交推送，完整本地 gates 14/14（216.0 秒）、Host 1809/1809、发布工具 12/12；渲染夹具跳过 1 项 UAT。随后补修完整任务投影中的历史终态不计入成员当前持单，专项 5/5 通过，补修最终完整 gates 14/14（215.0 秒）、Host 1810/1810、发布工具 12/12，渲染夹具跳过 1 项 UAT；本地验证通过不代替新 HEAD 的远端 CI。首批 `0bb15f1` 的 Node 22/24 CI 已通过；[草稿 PR #175](https://github.com/mystic7c/dsh-superagent-panel/pull/175) 以 develop 为 base，未合并。自动开 PR 的“已有 PR”输出与查询结果不一致，因此本轮手工创建草稿，不修改工作流文件。隔离实例已停止，Ego 空间已关闭，测试 profile 已卸载插件且 dump 条目为 0、端口 HTTP 000。代码、构建产物与文档同时交付，分支推送后核对远端 HEAD 和 CI；CI 实际状态以远端为准。完整日志与截图在 `verification/ui-ux-2026-12-13/`；当时的多卡遮挡已由后续 `9310f5f` 降级修复，UI-02 其余边界仍未关闭。继续工作优先处理实施记录的剩余项；不要再次从“仅原型/未接线”的旧基线开始。


### 2026-12-13 UI-01–UI-05 纳入业务联合交付

用户确认 UI/UX 与 `product-design.md` 在同一产品计划内推进。执行入口为 [产品设计 §11.4](product-design.md#114-前后端联合交付与-ui-切片)，具体前后端任务和数据依赖见 §11.4.2，共同接受条件见 §11.4.3，C2/C3 扩展及任务交接见 §11.4.4。视觉、交互和动效继续按 [UI 规格](ui-redesign.md#开发切片与验收) 与独立原型落实。业务分期沿用产品设计 1.9，详细设计实现包按实际开放范围衔接。

| 在手方向 | 现在接续的 UI 任务 | 数据核对与共同验收 |
| --- | --- | --- |
| C1 目标、候选、证据和决定 | UI-01，并带入 UI-04 | 复用目标与精确差异，核实 `ac.confirm`/工作流决定的候选绑定、可信身份、冲突/未知查询与持久回执；同一真实工单走通 ADE-01/02 的审阅决定 |
| C1 工单/Run、成员和阶段投影 | UI-02，并带入 UI-04 | 核对任务集合、真实阶段和持有者；完成协作链、分组、卡片和抽屉的一致呈现，交接方向依据有效记录 |
| A0-A 事件/回执与 A0-B 运行事实 | 对应 UI-01/UI-03/UI-04 接口与子任务 | 内部存储已具备的局部能力与实际公开接口分别核实；有效版本、重放、更新顺序和未知运行能够在页面核对 |
| C1-A/B 岗位实例、计划与证据 | 扩展 UI-02/UI-03，同步 UI-04 | 新实例身份、任务归属、交接和版本失效随后端实现接线；以真实协同另行验收 |
| A0-C 来源许可、成员配置与 C1-C 页面试点 | UI-05 及所涉及的 UI-04 | 来源到决定、成员到实际 Run、配置保存到生效及历史快照可追溯；真实 Octo 按原渠道验收 |
| 后续 C2/C3 达到自身门槛 | 复用 UI-01–UI-05 扩展 | 按 ADE-05/06 核对子候选和整合，按 ADE-07/08 核对实际部署与取证；各组合记录实际开放范围 |

接手顺序为先把 UI-01 与 UI-02 的已核验数据入口、缺口和联合样本写入当前任务，UI-04 的版本、权限、退出未知与预算条件随这些任务实施。前端布局、控件和可访问性可提前用标注的夹具推进；实际交接动画待对应事实接线后验收。UI-05 跟随所涉及的流水、成员、设置功能。

每个任务或 PR 使用以下交接内容，前后端可以由同一实际 Agent 执行。

- 产品章节/实现包和 UI 编号，当前实际开放组合。
- 前后端负责人或实际 Agent，接口/字段核对结果、数据依赖与仍缺的能力。
- 同一目标、工单、Run、候选、契约和操作者组成的联合验收样本。
- 自动化结果、隔离 DSH 的 Ego 走查、原始记录与页面表现的一致性，以及实际执行范围。
- 已完成、未决项、下一步和证据入口，缺数据时可继续推进的布局/控件工作也明确记录。

历史 G-000002 的余量冻结，作为只读素材回查；需要真实推进的联合样本使用当前获准且满足退出、权限与额度条件的目标。

本轮变更为交付计划与三份规格/交接同步。已完成状态仍按实际实现和联合验收登记，原型演示沿用其模拟标识。本轮三份文档的 UI 编号与 105 个本地引用检查通过，完整 gates 14/14、Host 1804/1804、发布工具 12/12；渲染夹具跳过 1 项 UAT。此前 UI 文档轮的检查记录按其基线保留，当前记录属于本轮任务。

### 2026-12-13 UI 设计与独立原型

用户指定 `docs/prototypes/goal-cockpit.html` 的视觉与交互，要求增加动态、协作链、状态泳道、同一工单在成员之间交接和阻塞后的返工，并要求将整体设计固化为后续前端开发依据。

本轮设计入口为 [UI/UX 设计规格](ui-redesign.md)，独立原型为 [C1 验收工作台](prototypes/c1-review/index.html)，素材与试点说明见 [原型说明](prototypes/c1-review/README.md)。规格覆盖需要你、目标工作区、宽证据审阅、回执、成员/阶段分组、动效、响应式、数据映射、能力缺口及 UI-01–05 开发切片。旧目标表方案的“只逐页 refine”交接由本轮规格更新。

已完成原型和设计文档，Ego Lite 已检查播放暂停、阻塞后补齐、卡片移动、分组、抽屉及 Esc 焦点恢复、AC 回执、390px 与 reduced-motion，原型自动化交互检查通过。角色交接与时序是情境演示，C1 原始素材与模拟边界有明确说明。

后续前端按上节联合交付计划，从 UI-01/UI-02 数据契约核对与 UI-04 对应异常开始。正式接线仍需逐项验证交接事实、AC 候选版本绑定和真实回执、最终候选完整差异、双语与宿主明暗主题。`DESIGN.md` 及 sidecar 在正式组件落地后按实际实现更新。本轮变更位于独立原型与文档，交付状态以工作树为准。 本轮文档引用与差异检查通过，完整 gates 14/14、Host 1804/1804、发布工具 12/12；渲染夹具跳过 1 项 UAT。

## 文档整理

2026-12-13 删除 23 个过时文件及历史窗口交接，当前开发入口见 [文档导航](README.md)。旧目标方向和工作流评审中的有效状态约定、10 条 FR-SDLC 与 43 条 AC-SDLC 分别保留在 [目标兼容契约](reference/goal-contract.md)和 [固定工作流契约](reference/workflow-contract.md)，当前 Bot 派单参考见 [兼容说明](reference/worker-bots.md)。原来依赖旧文件的状态检查和测试使用新路径，断言继续有效。

业务以产品设计为依据，视觉交互以 UI 规格为依据，当前实现和验收范围核对 AC 台账及源码。原型索引指向本轮 C1 原型和用户指定的 goal-cockpit 视觉参考。系统需求的旧讨论状态与“下一步再做产品设计”指令、T06 的旧未修复描述也已按当前事实更新。

本轮完整 gates 14/14、Host 1804/1804、发布工具 12/12；渲染夹具跳过 1 项 UAT。状态检查覆盖 10 类页面状态和 13 个原因码，兼容说明保留 43 条 AC-SDLC 与 10 条 FR-SDLC。

## 当前实施基线

完整状态与剩余条件由 [59 条 AC 台账](ac-orch-progress.md)维护，当前实现分类为已有实现 6、部分实现 38、尚未实现 15，验证分类为首交适用范围通过 16、自动化已验 24、待真实验收 4、待验 15。完整系统逐项验收按原定义推进。

| 领域 | 已有事实与边界 | 接续入口 |
| --- | --- | --- |
| C1 首交 | 单仓库、隔离 DSH + Codex、同工单停止/接手与精确候选审阅已留证，真实范围见验收报告 | [C1 验收](c1-acceptance-2026-12-11.md)，新增 UI 按 §11.4 重新核对真实入口 |
| 内嵌执行与状态 | 目标、台账、生命周期、预览/群绑定、停止及迟到结果等已有加固与回归 | [AC 台账](ac-orch-progress.md)的已确认范围和剩余条件，以及对应源码测试 |
| A0-A | 存储、唯一控制者基础、本地请求回执与事件已有局部实现；独立服务、CLI、DSH 桥和旧 JSON 迁移仍待接线 | [存储分片](plans/a0/storage-slice.md)、[详细设计](orchestration-detailed-design.md) |
| UI/UX | UI-01/UI-02/UI-04 已正式接线并加固；UI-03 读取健康/快照更新已实现；UI-05 成员入口与设计归档已有进展，完整联合验收仍有缺口 | 本页当前接续摘要、[UI 实施记录](plans/ui/implementation.md)、[产品设计 §11.4](product-design.md#114-前后端联合交付与-ui-切片) |
| 完整协同、Octo、C2/C3 | 按原业务能力、开放组合和实际环境分别取证 | [产品分期](product-design.md#113-ade-能力对照与分期)和当前 AC 剩余条件 |

Git 分支、HEAD、远端 PR/CI、在手工单与当前运行在接手时核对，测试和发布结论锚定其实际版本。最新开发指令来自当前用户授权、任务契约和上述设计。历史窗口额度、旧“下一步”和早期缺陷清单已从本页移除。

## 下一步

1. C1 材料复验先补证据：找回原工作区的 `workflow/G-000002/records`、对应规格和精确候选对象；核对目标、工单、Run、候选与契约是否为同一版本。找不回则保留历史/未知状态，改用当前获准的新工单开展完整验收，不把回放台账的「5 条通过」当作已核实的逐 AC 结论。
2. 资料齐备后，在获准的独立载体或新真实工单上复验逐 AC 决定与持久回执、最终工作流决定和终点。候选确认写路径已验证，不重复从“仅能打开表单”开工；规格缺失导致的 0/0 不能满足此完成判据。
3. UI-02 补单卡飞行的实际浏览器证据；多卡继续采用已验证的原地淡入。只有业务需要并行空间飞行时才实现不遮挡路径。UI-03 接 Host 停滞投影与后续权威事件；UI-04 按 `<field>I18n` 约定补其余原因族；UI-05 核对成员配置到实际 Run、保存到生效/历史快照的联合样本。2026-12-15 的 UI-01/UI-02「需要你」工作台已落地；待在含真实 blocking 工单的样本上补浏览器走查。
4. A0-A 按存储分片与详细设计继续接独立服务、受保护控制入口和桥接。岗位实例、交接方向、真实 Octo、C2/C3 各依本身前置和接受条件推进；不解除历史 G-000002 的未知用量冻结，不把技能或 UI 操作视为新增运行权限。
5. 每项变更记录其实际版本、自动化/远端 CI、隔离页面与真实业务证据，更新本页和 AC 台账。当前需求是交接文档同步，不据此执行发布、合并、Desktop 安装或新的业务决定。


## 历史 Git 接续基线（1.6.3）

当时分支为 `feature/product-design-ui-redesign`，基于 `origin/develop` 的 `48c0911`（1.6.3 回并后），PR #230 已创建；`c7feb51` 为「需要你」工作台、`832e3ea` 撤销同一提交误入的试改，目标句子双语改动随本分支后续提交。`42260cb` 是早期 UI 实施起点，`41e4929` 后已继续完成多卡降级、英语表单、原因 code、UI-03、C1 材料复验、UI-05 归档和隔离候选确认写入记录，不能再把这些列为全部尚未开始。

[草稿 PR #175](https://github.com/mystic7c/dsh-superagent-panel/pull/175) 待审阅合并；已核对的精确 CI 版本见当前接续摘要。接手时仍需重新核对本分支/远端 HEAD、工作树、目标和运行；本次文档修改不改变任何现有运行或预算。

## 开始与接手

1. 先读 [AGENTS.md](../AGENTS.md) 与本页，再读正在处理的工单和相关设计。以用户当前授予的范围及实际任务契约为准。
2. 核对 Git 分支、HEAD 和工作树状态。延续正在进行的工作时，确认由谁占用哪些文件、工作树或运行。遇到并行修改，保留对方的内容，只推进互不冲突的部分。
3. 从上一次交接定位当前任务、最后确认的版本、可复用证据和下一步。遇到旧链接或不一致，按 Git、远端 PR、运行台账或证据原件核对，并留下差异及复核入口。
4. 接手运行前，先核对原 Run、是否确认退出、在途外部动作、当前权限与可用额度。结果未知就保留占用和待核对状态，待证据明确后再续跑、改派或发布。

## 何时写交接

| 情况 | 写在哪里 | 谁维护 |
| --- | --- | --- |
| 项目目标、优先级、阶段验收或关键阻塞变化 | 更新本页的当前基线、状态和下一步，并链接依据 | 承担该阶段集成或维护的当前执行者 |
| 工单暂停、改派、等待决定、失败待复验或交付 | 对应工单、PR 交接说明或已启用的运行报告入口 | 掌握本轮实际结果的执行者或操作者 |
| 面板 worker 完成本轮 | 当前任务报告，包含改动、验证、未决与下一步。由执行器持久化和交付 | worker 写事实，执行器管理运行、停止、发布与回执 |

中途离开时先保存一份可接手的记录。普通提交、轮询和没有新事实的会话无需刷新项目交接。多人并行时按工单单独记录，由集成者归并跨任务的变化。正式发布仍记入 [CHANGELOG.md](../CHANGELOG.md)，发布前变更记入 [changelog.d](../changelog.d/README.md)。

## 工单交接模板

```md
### 工单交接

- 目标与范围：目标/工单 ID，当前契约或 AC，声明终点。
- 当前版本：分支、HEAD 或候选，原 Run 与新 Run（如适用），是否有未提交改动。
- 已完成：可观察结果、主要变更与相关链接。
- 验证：环境与版本、命令或证据、结果及其适用范围。分别写明未跑、失败和结果未知。
- 未决与风险：剩余项、阻塞、责任人或所需授权。涉及接手时写原 Run 是否退出、在途动作和额度。
- 下一步：一项可直接执行的动作，列出执行者、前置条件和完成判据。
```

验证锚定继续工作的版本。本地测试、隔离 Git 发布、GitHub CI、合并、部署和人工验收按各自的事实记录。交接正文使用仓库内相对路径和获准分享的证据链接，敏感配置、令牌和完整会话留在原有受控位置。一次中断、摘要或自动生成的说明不会改变原任务的许可和交付条件。

## 面板中的任务交接

**已做成工单详情的固定能力（C1，第一张卡）。** Agent 跨会话恢复或换人审阅时，最常缺的是“依据哪个版本、为什么停、现在可做什么”。详情页现在有一张「任务交接」卡（需求之后、改动内容之前，也是一个跳转），把目标、契约、最近一次运行、冻结候选、交付、已完成、未决与下一步放在同屏；交接摘要、变化路径、下一步仍写在运行记录里，卡片只做聚合与链接，项目级目标和优先级继续由仓库维护。 [现有运行记录](pages.md) · [交接记录的生成](../lib/live/executor.js) · [交接卡的实现](../client/src/ticket-detail.js)

- 卡片复用目标、工单、Run、候选、闸门及证据的现有投影，展示已完成、未决和下一步。操作者能补充说明，机器可验证的状态保留其真实来源。
  **现状**：复用 `ticketView` 的既有投影，不新增 Host 接口——「未决」只列要人来做的等待（答问、闸门、失败、未知退出、流水线持有、待验收），
  已经交付（合并 / 部署 / 验收）的工单不再复述上一次运行留下的 nextAction，改说「已验收，无待办」。
  冻结候选的 commit 可直接打开同一 Run / 候选的精确差异（与运行记录里的「审阅候选差异」同一条请求）；最近一次运行与「上一次运行」都直接打开对应 Run；
  闸门行给出通过 / 失败 / 待决定的摘要，验收证据行给出合并、UAT 可达与构建变化，两者分别跳到闸门结果和验收卡；
  答问、闸门、失败、验收等未决项各自跳到对应区块；下一步在页面有对应区块时也带「去处理」入口（答问 / 闸门 / 运行记录 / 验收），
  发布等页头动作仍留在页头。
- 在交付、确认停止、失败待处理或明确移交时生成交接。历史交接随原 Run 保留。旧版本和未知退出有明确提示。真正接手时仍走现有的版本、权限、运行及额度校验。
- 先用于 C1 的一个工单。在没有原会话的情况下，让接手者独立说出当前候选、证据缺口和可做的下一步，并继续现行受控路径。若现有摘要已足以完成操作，增加精确链接与状态即可。记录需要反复翻找的对象和实际障碍，再决定是否扩大。

## 纯验收的只读补验

已有业务工单可能产生外部写入。先通过正式接口核对业务编号和结果，保留对账记录。禁止用普通重派恢复已执行的业务工单。

原目标等待人工且原实例确认退出后，通过 workflow.confirm 提交 requestId、expectedRevision、expectedTarget、target（origin/dev）、environment（uat）和 recovery。recovery 包含 reason、retest（需复验的 AC 编号数组）及 operations（脱敏 ref 和 confirmed、failed、unknown 或 not-run 状态）。未知结果只能只读对账。此入口仅支持规格及 Java 测试变更。业务代码变动、方法或范围变更需重新评估。新工单只拿只读权限。旧记录保留原版绑定，读取时重新检查源记录和工件，不能据此重放写入。

验证入口为 lib/live/acceptance-recovery.test.js 和工作流回归。安装后核对原目标契约版本、继承来源、补验工单权限、证据和完成状态。未完成的验证不做签收。

### ml-ebs 业务纯验收

新业务纯验收目标的 local-uat 节点先派只读预检工单，按 AC 检查环境、账号范围、审批职责、依赖、期间和样本。环境或报告异常最多自动重试一次。启用按需协助时，预检可请求 L1 或 L2。依赖问题等待外部恢复，权限不足等待授权。

缺样时需要单独勾选备样授权（prepare-samples）。仅按缺样 AC 的计划通过正式 UAT 接口备样，回读并记录账号、业务编号、EBS 编号及保留策略。结果不明时先对账。服务按阶段停止并重启，每张工单按原规则计费。预检及备样记录保存在 businessHistory，均不计作验收。

验收按子条件核对证据。输出格式错误时可从本次实例的 verification.json 恢复报告。禁止自动重放业务写入，补验前核对已发生操作。

## 第四批独立分支

隔离验收入口及配置见 [执行声明](instance-dispatch.md)。内核 schema 7 仅使用新目录。仅验证只读服务检查，未开放业务备样、登录和环境写入。禁止直接切换日用 profile。

## 第五批独立分支

在 refactor/universal-runtime 上实现了声明式条件写入、回读对账及逆序恢复。使用面板设置和目标级授权，详见[执行声明与服务验收](instance-dispatch.md)。当前模型负责验收判断，自动生成计划留在第六批。只允许在独立状态目录内测试。请勿将隔离验收结果当作真实项目业务签收。

## 第六批独立分支

自主规划、计划冻结、原始证据复核和报告重建已接入独立验收目标。详见[执行声明与服务验收](instance-dispatch.md)。模型根据声明能力和非敏感材料选择操作，实际写入和恢复由 Host 执行。交付依据使用 Git 和流水线事实。测试入口为 inspection-planner.test.js、acceptance-recovery.test.js、merge-deployment.test.js 和隔离验证脚本。不向日常 profile 安装。
