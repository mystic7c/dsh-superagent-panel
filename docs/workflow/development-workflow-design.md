# 开发工作流设计：复用、改造与新增

> 状态：设计评审稿，尚未实现；不表示真实业务 UAT 或发布已验收。
> 日期：2026-12-08；设计版本：2.0；需求基线：[开发工作流需求 1.1](development-workflow-requirements.md)。
> 代码基线：`4e58048`，运行代码对应 1.5.295；工作树的 1.5.296–1.5.298 为本轮文档及版本元数据变更。
> 本文按当前代码调用链重新组织，覆盖 FR-SDLC-001–010、AC-SDLC-001–043。所有拟新增字段、函数和接口均明确标注。
> 新一轮产品设计以[系统需求说明 1.6](../system-requirements.md)（讨论稿）为输入；本文保留为既有工作流方案参考，不代表已覆盖阶段内多 Agent 协同或独立编排内核。
> 本文中的 Bot 沿用旧“可复用定义”语义；新基线将其迁移为岗位定义，并区分 Agent 实例与 Run，不能把旧 botId 直接当成员身份。

## 1. 分类与设计边界

| 分类 | 本文含义 | 判定粒度 |
| --- | --- | --- |
| 复用 R | 既有机制与行为保留，调用它完成原有职责 | 例如 Git 分支守卫、worker 后端、推送结果核对 |
| 改造 M | 扩展既有入口、数据或控制路径，使它满足新契约 | 例如给执行器增加工作流暂停点，给现有派单增加节点约束 |
| 新增 N | 当前没有对应的业务能力，需要新实现 | 例如节点控制器、逐 AC 验证求值、完整候选身份 |

一个文件可以同时承载复用函数和改造函数；下文按能力分类，不把整个 `executor.js` 或 `goals.js` 笼统标成复用。
目标是利用现有执行底座补齐控制层，不另建一套工单、Bot、worker、Git 或通知系统。

本轮只重整设计及文档入口/版本记录，不实施以下运行功能。需求范围、43 条 AC 和 M1–M3 分期保持不变。
阶段归属与节点角色是新控制层的概念；既有 `goal.phase`、Ticket 状态和 Run 检查点继续各司其职。

## 2. 当前功能：按实际调用链确认

### 2.1 已有执行链与目标链

```text
消息接单 / 手工建单
  → buildRecords / injectTicket
  → engine.autoExecute 或现有运行入口
  → executeTicket
  → resolveDispatch 选 Bot + resolveRoute 定交付类型
  → prepareWorktree → prepareCommand → worker
  → checkDeliverable
      report：保存正文与证据 → Ticket closed（不运行 change 的闸门/提交链）
      change：工程闸门 / 有限返工 → finishPipeline
             → postGatesCommand → 守卫 / commit / push / MR
  → refreshTicketCi / verifyTicket / acceptTicket 等观察和人工入口

目标：goalDraft → GoalStore.open → goalTick → GoalStore.tick → project
  读取关联工单、人工接受和部署事实，更新范围/轮次/完成条件并通知
  目前没有完整的“测试建单 → 缺陷拆单 → 修复 → 复验”节点派发闭环
```

源码入口：[目标节拍](../../lib/live/engine.js#L2848)、[接单后自动执行](../../lib/live/engine.js#L3953)、
[执行器](../../lib/live/executor.js#L1545)、[交付段](../../lib/live/executor.js#L1280)、[目标汇总](../../lib/live/goals.js#L902)。
工单级定时执行已有独立节拍和防重，见 [scheduleAutomation / tickSchedules](../../lib/live/engine.js#L1795)；
工作流使用现有唤醒来源，不再增加一条后台定时链。

### 2.2 影响本设计的代码事实

| 编号 | 代码确认的当前行为 | 对新需求的影响 |
| --- | --- | --- |
| B01 | [GoalStore.open](../../lib/live/goals.js#L292) 已冻结 AC id、规格摘要、范围、轮次上限、参与 Bot，并对同仓 loop 目标排队 | 可保留身份与旧模式；尚无需求/设计产物契约、模板实例和节点依赖 |
| B02 | [tick](../../lib/live/goals.js#L1016) 从工单接受推导非人工 AC 通过；[acIdsOf](../../lib/live/goals.js#L1516) 也从正文识别编号；规格变化更新摘要并继续 | 正文关联不能当验证；新目标须切换唯一判定写源及版本失效规则 |
| B03 | [confirmAc](../../lib/live/goals.js#L680) 有范围检查、结果、时间和可选证据文字；[close](../../lib/live/goals.js#L446) 也会写 `state=done` | 可复用入口与历史展示；不具备版本绑定签收和“完成/归档/例外交付”完整区别 |
| B04 | [resolveDispatch](../../lib/live/dispatch.js#L296) 是工单指定、仓库单 Bot、正文点名、模型/默认；显式 id 不存在会继续下一层，显式选中者不必来自可用候选 | 普通工单保持原语义；工作流指定者需严格校验并禁止静默替换 |
| B05 | [executeTicketInner](../../lib/live/executor.js#L1545) 已接受 per-run `bot / deliverable / extraContext`，保存 `run.bot / dispatch / route`，并拒绝禁用后端 | 不需要重新设计执行 API；缺少节点来源、任务角色、不可变快照与启动许可核对 |
| B06 | [workerTask / workerContext](../../lib/live/executor.js#L242) 已携带修订、Q/A 和[引用工单背景](../../lib/live/references.js#L46) | 可扩展已有任务构造；引用报告/正文会截断且无精确产物版本，不能直接当权威依赖 |
| B07 | [prepareWorktree](../../lib/live/repo.js#L124) 从基础分支准备/复用工单工作树 | 新验证工单直接走它会读错候选；需在执行器增加准确候选的验证现场路径 |
| B08 | [finishPipeline](../../lib/live/executor.js#L1280) 在 gates 后运行可能修改文件的 `postGatesCommand`；`allowPush=false` 仍可能本地 commit；[publishTicket](../../lib/live/executor.js#L2706) 还会重跑 gates/调用修复 worker | 不可把禁推送/干跑当复核暂停点；冻结必须覆盖后处理，所有交付/返工路径须重新核对许可 |
| B09 | [acceptancePlan / releaseAcceptanceRound](../../lib/live/executor.js#L676) 保存工程检查，人放行会将失败/错误检查改为 skipped；[set_verify](../../lib/live/worker-tools.js#L170) 只记录检查提示 | 工程轮次可继续用；新流程需独立保留原始失败、例外和逐项业务验证 |
| B10 | [worker-tools](../../lib/live/worker-tools.js#L83) 是 DSH JSONL 报告；[CLI 返回](../../lib/live/worker-cli.js#L412) 明确 `report: undefined`，虽已有 outputSchema 参数 | 跨后端验证附件接入需要改造；不能把已有 set_verify 或 CLI 最终文本视为实测结果 |
| B11 | [createRunRecorder](../../lib/live/executor.js#L903) 把完整 Run 存 operations，把 summarizeRun 轻索引存 state.runs；[summarizeRun](../../lib/live/operations.js#L33) 不带 bot/usage，索引最多 100 条，完整台账最多 500 条 | [goalContext](../../lib/live/engine.js#L2361) 仍读轻索引，预算与参与者不能假定完整；新控制器须读完整运行并持久累计 |
| B12 | [推送意图与核对](../../lib/live/executor.js#L589)、[MR 查找/接管](../../lib/live/executor.js#L509)、[启动对账](../../lib/live/engine.js#L1008)、[检查点恢复](../../lib/live/executor.js#L2215) 已存在 | 复用底层恢复，不重造 push/MR 台账；新增节点与工单的跨文件对账仍有必要 |
| B13 | [GitLab CI/部署观察](../../lib/live/executor.js#L2467) 会匹配 MR head 和合并提交；[verifyTicket](../../lib/live/executor.js#L3230) 的另一条路径可据页面指纹变化判 deployed | 不同来源证据强度有别，新终点不能仅凭 Ticket deployed 或页面可达声称准确版本部署 |
| B14 | [GitHub client](../../lib/live/github.js#L36) 只有 PR 读取；[现有 API](../../index.js#L147) 做同源和自定义头检查，未在插件请求契约中提供实名操作者主体 | GitHub 必需 CI 是新增读取能力；人审身份适配也须明确前置条件，不能宣称已有细粒度鉴权 |

以上是本地代码核对结果，不推定已安装插件、真实 CLI、UAT 或生产链路已经通过验收。

## 3. 新需求与当前功能的总对照

R/M/N 详细编号见 §4–6；AC 指需求文档的 `AC-SDLC-*`。

| 需求 | 复用 | 改造 | 新增 | 验收范围 |
| --- | --- | --- | --- | --- |
| FR-SDLC-001 契约与路径 | R01 目标入口、R04 AC 语法 | M01 目标生命周期、M09 配置/草案 | N01 模板控制、N02 契约状态 | 011–012、023、028、034 |
| FR-SDLC-002 节点与派单 | R02 Bot/后端、R03 运行参数 | M03 节点选人、M04 验证现场 | N01 节点与独立性规则 | 013–015、035–036、042 |
| FR-SDLC-003 逐项验证 | R04 AC、R05 工程检查 | M02 结果写源、M05 附件传输 | N03 验证记录及求值 | 001–003、006、038 |
| FR-SDLC-004 证据与版本 | R06 脱敏/证据比较 | M02 规格固定、M04 候选、M07 证据保留 | N03 有效性、N04 候选身份 | 004–005、007、010、016、030 |
| FR-SDLC-005 人工与例外 | R07 待办/群命令 | M06 人工决定与入口分流、M12 API 身份 | N02 决策修订与审计、N03 例外求值 | 006–009、022–023、029 |
| FR-SDLC-006 候选与发布 | R08 Git/推送/MR、R09 平台观察 | M04 冻结与交付、M08 终点/CI | N04 完整候选 | 013、016–017、024、028、031–032、040 |
| FR-SDLC-007 恢复与预算 | R03 停止/恢复、R08 外部核对 | M10 累计预算与恢复接入 | N01 动作规则、N02 意图/预留/所有权 | 018–021、025、033、043 |
| FR-SDLC-008 界面与兼容 | R07 四页/待办、R10 原子配置写 | M01 兼容分流、M09 配置、M11 界面/指标、M12 API | N02 修订控制 | 011–012、015、022、026、029、041 |
| FR-SDLC-009 存储可追溯 | R06 证据规则、R10 持久化原语 | M07 存储引用、M05 report 接入 | N02 必需记录保留 | 003、010、026–027、030、039 |
| FR-SDLC-010 阶段/Bot 联动 | R02 Bot、R03 参数、R07 详情 | M03 选择、M05 任务包、M11 投影 | N01 接力/回退 | 034–043 |

## 4. 复用：继续调用的既有能力

| 编号 | 复用内容与源码 | 复用边界 |
| --- | --- | --- |
| R01 | [GoalStore 草案/编号/范围](../../lib/live/goals.js#L231)、[goalsView](../../lib/live/engine.js#L2391) | 保留 Goal 身份和旧模式；不把投影当新流程控制器 |
| R02 | [worker-bots v3](../../lib/live/worker-bot.js#L23)、后端探针、Bot 角色/模型/技能注入 | 不增加五套内置 Bot，不让 Bot 自述申请权限；generalist/reviewer 定义继续使用 |
| R03 | [executeTicket 参数](../../lib/live/executor.js#L1545)、worker/CLI 适配器、[停止](../../lib/live/executor.js#L1650)、[continuationOf](../../lib/live/executor.js#L831) | 单次运行、停止、普通返工续传可复用；独立验证需要冷启动，Codex CLI 不能承诺已有会话续传 |
| R04 | [parseAcTable / collectUses](../../lib/live/specs.js#L88) | 六列格式和 UC/AC 关联直接保留；读取工作树的 probe 另作版本化改造 |
| R05 | [runCommand / gateCommandFor / runGatePhase](../../lib/live/executor.js#L83) | 命令超时、取消、目录守卫、输出标志、changedPaths 继续使用；退出码不自动证明所有业务 AC |
| R06 | [sanitizeText / sanitizeRound / compareRounds](../../lib/live/evidence.js#L65)、[diff](../../lib/live/diff.js) | 脱敏、截断标记和交付比较复用；旧有限 patch 不承担可重建候选职责 |
| R07 | [InboxStore](../../lib/live/inbox.js)、[NotifyStore](../../lib/live/outbox.js)、现有群命令、驾驶舱/工单抽屉/成员页 | 复用展示和通知通道；通知 unknown 不自动重发，不以待办“已读”代表决定已完成 |
| R08 | [repo.js](../../lib/live/repo.js)、[deliverPush / openOrAdoptMergeRequest](../../lib/live/executor.js#L509) | worktree、保护分支/路径、commit/push、远端核对与 MR 接管保留；钩子不等于强沙箱 |
| R09 | [refreshTicketCi / verifyTicket](../../lib/live/executor.js#L2467)、GitLab/GitHub 既有读 API、merge-gate 分类 | 复用已有平台事实；由新谓词筛选证据，不直接继承宽泛 Ticket 状态 |
| R10 | [serial](../../lib/util.js)、[writeFileDurable / renameDurable](../../lib/live/durable.js)、配置快照 | 保留串行写和原子替换；这些原语不提供跨文件事务、跨进程锁或自动业务幂等 |

## 5. 改造：在现有入口增加的行为

### M01 目标生命周期与唯一写源

改造 `goals.js` 的 open/tick/project、engine 的 openGoal/goalAction/goalTick 和群命令。
显式启用的新目标挂 `workflowRef`，身份仍在 goals.json；新控制记录只拥有契约、节点、决定、预算与新结论。
旧目标继续原行为。新目标跳过旧 tick 的 AC、终点、状态、阶段、轮次、预算与排队自动写入，由新状态生成投影。
不能只跳过 AC 推导而让两个控制器同时推进其它字段。

所有入口按 workflowRef 分流，包括群里直接调用 `goals.resume/stop/confirmAc` 的分支；
既有 goal.open/cancel/stop/close/range、correction.create、ac.confirm、spec.* 逐项映射或明确拒绝。
同仓排队同时考虑新旧活跃写目标，不把旧的“只有 mode=loop 占仓”守卫直接当完整新锁。
新目标归档 incomplete 不再仅据 `goal.state=done` 显示完成。

### M02 规格与 AC 判定

复用解析器，新增从指定 commit/path 读取正文的 helper，保存文件摘要和逐 AC 摘要；整组文件检查 AC 唯一性。
`probeSpecRepo()` 保留作当前仓库发现/缺口提示，不作为已确认规格的自动更新来源。
新目标不从工单正文或 `links.acceptance.ok` 生成通过。specDigest 变化先标待确认、保守失效；
确认修订才启动受影响节点，不静默采用新表。人工确认同样绑定目标版本和环境。

### M03 节点选人：扩展派单，不重造 Bot

在 dispatch.js 增加工作流专用解析入口（拟名 `resolveNodeDispatch`），复用探针、候选说明、模型调用和缓存。
现有 `resolveDispatch()` 的普通工单行为不变；新入口以节点契约做严格校验。

1. 检查系统/仓库限制、允许 Bot 范围、后端当前可用性及独立运行要求。
2. 选择节点明确指定；然后仓库 `workflow.nodeBots[kind]`，再 `stageBots[lifecycleStage]`。
3. 无明确指定时，仅适用节点可继承 `repo.bot`；必需独立验证不自动继承通用实施者。
4. 再由模型在有效候选中挑选；只有节点允许默认回退时才使用默认 Bot。

前两层的指定对象不存在/不可用/越界时等待改派，不继续下一层。模型返回也要复核，缓存键新增节点角色、
契约输入摘要、交付类型和选择策略，不能复用只覆盖工单文本的旧缓存答案。
选好后通过已有 executeTicket 的 bot/deliverable 参数调用，并在真正启动前再次核对许可。
run.dispatch 保留原字段，扩展 node 来源、理由、候选、定义摘要、降级与实施者关系。
改派保留原尝试，停止确认后创建新尝试；原预算不重置，不能在运行中直接更换身份。

### M04 执行器、候选和交付暂停点

这是改造，不是简单给现有 dryRun 开关换名字。保留普通工单现有行为，新目标执行路径为：

```text
原 prepareWorktree / prepareCommand / worker
 → 原工程闸门与有限返工
 → 交付内容准备（从 finishPipeline 提取 postGatesCommand）
 → 如内容变化，重跑必需检查；超过预算则停
 → 完整候选冻结 → workflow hold（无 commit/push）
 → 独立复核 / AC 验证
 → 核对契约、候选、检查、授权、预算、stop
 → 原 commit / push / MR 核心 → 观察声明终点
```

冻结后的提交树必须匹配候选。后处理、闸门生成物、基线更新、rebase/rebuild 或任何改动产生新候选并重验。
若后处理和闸门反复修改内容而无法稳定，按次数/时间预算停车，不无限循环。

暂停信息放新节点状态与 ticket.workflowHold；Ticket 可保持 ready，Run 复用 gates-passed 并增加 workflow-held
原因，界面显式显示“待独立验证、未交付”，不能暗示已 commit。普通 ready 的自动执行、定时重跑和手动运行入口
需增加新目标许可检查，避免暂停后被旧队列再次执行。

验证工单不能直接 prepareWorktree 后就运行报告：按准确 candidateRef 构造独立现场，核对 manifest 后才启动。
依赖准备写到允许的准备目录，report 的正文/附件写外部专用目录；前后比较候选摘要。
强隔离未实现前只声明变化检测与执行契约，不能声称任意后端都被 OS 强制只读。

`publishTicket`、`resumeTicket(release/retry)`、`resumeFromCheckpoint`、answer/revise/rerun、merge-repair、
自动重跑及 CI 自动合并都必须核对新许可。新目标的程序发布不得沿用 publish 内部自动叫修复 worker 的行为；
失败返回控制器生成实施尝试，重验后再发布。核心提交/推送/MR 函数复用；入口不能复制第二套发布流水线。
已确认 postGates 准备与指纹不能在继续交付时无条件再跑，防止复核后修改。

### M05 任务包、report 与跨后端附件

扩展已有 workerBrief/workerTask/workerContext，不另建上下文服务：

| 必需内容 | 接入方式 |
| --- | --- |
| Goal、节点、角色、attempt、契约版本、范围与 AC | engine 从新状态组装，经 extraContext/结构化引用注入 |
| 需求/设计/规格、候选或部署、检查和失败证据 | 精确引用直接提供；references.js 继续作补充背景，截断不能满足权威依赖 |
| deliverable、产物 schema、结果目录、边界、预算、阻塞问题 | 由执行器生成，不接受 worker 自报授权 |

report 仍必须无候选修改且有可读正文；change 才允许仓库变更。需求/设计需入库时开独立文档 change 节点，
入库的真实 commit 再作输入。文档如果属于候选变更，也要遵守冻结/失效。

DSH 现有 JSONL 工具继续作进度、产物和问题通道；set_verify 只是检查建议，不能被导入成 passed。
CLI 当前不返回 run.report，需要增加执行器分配的持久结果目录/附件参数及统一导入；
不能依赖 runCliWorker finally 会删除的临时目录，outputSchema 也不等于已完成验证附件能力。
DSH 和 CLI 最终都走同一 schema 校验；工具缺失时可以读受控结果文件，无附件保留人读报告并显示未验证。

独立验证始终使用新 Run/session；DSH 和 Claude 的既有续传只用于普通返工且需重新注入契约，
Codex CLI 当前没有可承诺的续传。不得因 executeTicket 的 resume/revise 自动续会话而破坏独立性。

### M06 工单验收、人工决定与例外

保留 acceptance.json 的工程轮次和工单接受/拒绝历史，新结论引用 N03 记录。
新目标的 release 不改写失败检查成 skipped；写独立例外记录，保留原始结果、理由、版本、范围、操作者。
不可豁免规则直接拒绝；允许例外的目标结果为 accepted-with-exceptions，不能显示全部 AC 通过。

现有 acceptTicket 要求 merged/deployed，不能拿它完成 pr-ready 的节点或目标验收；PR 终点由新谓词求值。
现有接受后的 worktree/分支清理由新引用计数约束，不能删掉仍被复核/待发布节点使用的现场。
worker 的 ask_human/Q&A 继续复用，但新目标答复经目标/节点/修订/身份校验；契约改变时失效下游产物，
不能直接用旧 answerTicket 的“带 Q/A 重跑整单”路径绕过控制器和预算。

### M07 证据引用与保留

交付 evidence.json 继续保留有限摘要和比较，不承担全部权威事实。operations 500 条、轻索引 100 条、
交付证据 20 轮和截断 patch 都不能成为完整候选或长期验证唯一来源。
新结论依赖的最小记录/附件写入 N02 的固定引用记录；外部 CI/部署保留原始 URL 和摘要，必要材料离线副本有上限。
脱敏、截断或丢失导致无法复核时标证据不足；历史结论保留，后续自动动作不能继续采用失效证据。
新状态先写不可变记录，再原子更新引用，孤立记录可按稳定 id 找回；不复制第二份可编辑 PRD。

### M08 发布终点与平台观察

| 新 endpoint | 复用事实 | 必须改造/新增的检查 |
| --- | --- | --- |
| report-delivered | report 正文与既有交付包 | 必需附件/决定完整、输出可读取；不暗示代码或业务通过 |
| pr-ready | GitHub PR 查询、GitLab MR、现有 push 事实 | 正确 repo/base/head、候选对应提交、必需 CI 清单及结果、所需复核/AC |
| merged | MR/PR 合并观察与 git 祖先关系 | 目标交付对应 merge commit，前置验证完整；不通过人工接受短路 |
| deployed-verified | GitLab 匹配 merge commit 的部署 job、已有健康观察 | 指定环境准确构建身份、约定观察与业务 AC；页面指纹/可达性单独显示 |

在现有 github.js 新增 check-runs/status 及分页读取，复用 HTTP/重试/PR 映射。
必需检查清单首版显式配置并记录摘要；规则无法读取或未配置时阻塞，不猜“所有返回检查绿即可”。
只认当前 head 的明确成功，缺项、pending、失败、取消、neutral/skipped、分页不全或未知都不算通过。
不能沿用 refreshTicketCi 对 manual/ci=false 仓库直接 no-ci 的分支实现 GitHub pr-ready。

GitLab CI 已有匹配与自动合并可保留，但新目标的 auto-merge 前增加同一许可检查。
verifyTicket 的页面指纹观察可继续服务旧目标；新 deployed-verified 无准确部署身份就等待，不能仅因 deployed 状态结项。
本插件 M2 只到 pr-ready，人按现有仓库规则合并；没有新增生产部署执行器。

### M09 配置、草案与启用

扩展 repos.js 归一化、live-json.js add/update 白名单与配置快照，增加 `repo.workflow`：
enabled、默认模板、nodeBots、stageBots、必需 CI 清单与预算默认值。字段是规划，不能直接写入现有配置。
enabled 缺省 false；nodeBots/stageBots 只选执行者，不增加 Bot 权限。
启动确认卡展示契约、路径、终点、可自动动作、预算和未知；确认绑定 revision 后才有效。
已存在材料可引用，不要求每阶段都起 Bot 或每一步都人工审批。

### M10 恢复、预算与完整 Run 数据

复用 ticket claim、停止 flag/AbortSignal、reconcile、checkpoint、pushRequest 和 MR 接管。
新增的是目标节点动作与 Ticket/Run 的稳定关联、累计预算和所有权；不另存一份互相竞争的 push/MR 结论。
recover 顺序必须先执行器对账，再目标动作对账、证据/预算重建，最后才派发。
leaseAt 只是步骤时间；ticket claim 是进程内锁，都不是跨实例所有权保证。

engine.goalContext / goalsView / 参与者和指标改读完整 operations 加新控制摘要；避免从轻索引取 bot/usage。
纯函数核对已确认 summarizeRun 会去掉 bot 和 usage；即使改读全量，窗口淘汰后也会丢失累计值，
因此每个新目标按 Run/workerAttempt 稳定 id 持久归并账目和参与者，不只对当前窗口求和。
底层 worker 未上报 usage 时记 unknown；CLI 当前解析也未提供统一用量，不能承诺完整 token 或金额封顶。

每次 primary/repair/review/验证 Agent 启动都先预留 workerAttempts，真正启动消费，明确未启动才退回，未知保留。
worker 内部启动子代理暂不具备全量跨后端计量；它们不能冒充受控独立验证节点，也不据此承诺精确总成本。
目标总工单/总尝试/业务轮次/活动时间分别限制，旧 maxTickets 的每轮语义保留。程序命令有超时，
外部/人工等待另计且有提醒。停止后不派新动作，恢复不清零预算。

### M11 四页界面与指标

保留现有导航和 Host 投影模式，改造 cockpit.js、ticket-detail.js、flow.js、members.js、settings.js 及相关模型/文案：

- 驾驶舱：五阶段产物与当前节点；旧六列作为 converge 细节。显示输入/输出版本、Bot 选择理由、下一步和阻塞原因。
- 工单详情：复用 Bot 改派、运行/证据查看；新节点改派走修订与新尝试，旧 rerun/publish/gate 按钮不得绕过许可。
- 流水：复用事实抽屉，增加节点意图、契约/候选变化、对账、例外和降级事件。
- 成员：复用 Bot 编辑与最近表现，按角色/节点补样本量、耗时、返工和独立程度；不新增五类 Bot 管理页。
- 设置：复用仓库编辑及保存差异，增加节点默认分配/必需 CI/预算；程序、人类节点不展示虚构 Bot。
- 指标：扩展现有 metricsView，记录人工事件、等待、可可靠计量的主动操作时间、全链时长/返工与 usage 覆盖率。

人工等待不等于人工投入工时；旧历史参与者缺失不能补造。UI 行为实施时才改原型、产物、DESIGN.md、
设计生成文件和渲染断言，本次文档不提前宣称页面已支持这些能力。

### M12 API 与人的身份

复用 `GET engine/goals` 返回新 projection，复用 `POST engine/goals/draft` / `POST engine/goals` 建草案/Goal。
复用现有 `POST engine/goal/:id/action` 分发新增 action：workflow.confirm、workflow.decide、workflow.assign、
workflow.validation.import；读取验证详情可新增 `GET engine/goal/:id/validations`，避免平行再造五个写 API。
写入 payload 增加 expectedRevision/requestId：同 id 同内容幂等，不同内容冲突；旧修订 409，不能迟到授权。
worker 附件由执行器内部导入，不向 worker 开任意写人工决定的接口。

当前插件 API 的 same-origin/header 检查不是实名身份；types/dsh.d.ts 的请求也没有可信 principal 字段。
新设计需要服务端 actor 适配：Octo 使用已有 fromUid/允许名单并保存消息 id；面板使用经确认可用的宿主身份，
若宿主只提供单机所有者访问，则如实记录 local-operator 与可信访问来源，不伪造实名。
尚无法可靠建立授权主体时，面板只建待决定请求，人审写入引导到可验证来源或保持阻塞；不得信任 body.actor。
该适配是 M1 人审写入的前置检查，不能推迟到界面完成后再补。群命令还需目标/节点/决定/修订短码绑定，
新目标不使用“任取活跃目标”接受签收；默认继续不增加授权。

## 6. 新增：当前代码没有的四项能力

| 编号 | 拟新增模块 | 边界与复用关系 | 为什么不能直接复用 |
| --- | --- | --- | --- |
| N01 | `lib/live/workflow.js` | 同一模块放版本化模板和纯函数 next-action；副作用仍由 engine/执行器承担 | GoalStore.tick 是汇总/投影，现有 schedule 是时间触发，都没有节点输入输出/依赖/回退裁决 |
| N02 | `lib/live/workflow-store.js` | 持久契约、节点、动作意图、决定、验证记录引用、预算预留和单目录所有权；复用 R10 原语 | 原子文件与有限 Run 台账不能表达跨文件业务幂等、修订冲突、长期累计与权威验证 |
| N03 | `lib/live/verification.js` | 附件 schema、AC 结果与有效性、例外/完成谓词；通过 N02 记录，不另建第二个存储器 | acceptance 当前是工程 gates + 工单签收；set_verify 是提示，不是逐 AC 实测判定 |
| N04 | `lib/live/candidate.js` | 完整 manifest/摘要、验证现场和引用寿命；复用 repo/diff/守卫 | base/head/changedPaths/24KB patch 都不能代表含未提交新文件的完整候选 |

不新增第二套 Bot registry、worker 后端、通知 outbox、工单任务库或任意 DAG 编辑器。
相比前稿，模板与 director 合为 N01；API 和上下文沿现有入口扩展，新增部分以实际缺口为界。

## 7. 新数据契约与控制规则

### 7.1 存储与对象

```text
仓库                           需求、设计、AC、需评审验证材料（commit/path/digest）
平台                           PR/CI/部署原始事实
原 goals.json                  身份、旧字段、新 workflowRef；新进度由控制记录投影
原 live-state / operations     Ticket/Run 与执行事实；有限窗口，非长期累计账
原 evidence/<ticketId>.json    有限交付摘要/比较，继续使用
workflow/<goalId>/state.json   新控制状态、revision、契约/节点/意图/预算/记录引用
workflow/<goalId>/records/     最小不可变验证、决定、回执记录
workflow/<goalId>/artifacts/   必需且有界、脱敏的附件；不存第二份可编辑 PRD
```

最小实例示意（均为规划字段）：

```json
{
  "schemaVersion": 1,
  "goalId": "G-000123",
  "revision": 1,
  "template": { "id": "change", "version": 1, "digest": "..." },
  "contract": {
    "revision": 1,
    "requirementRef": { "commit": "...", "path": "docs/requirements/example.md", "digest": "..." },
    "designRef": { "commit": "...", "path": "docs/design/example.md", "digest": "..." },
    "specDigest": "...",
    "acIds": ["AC-EXAMPLE-001"],
    "endpoint": "pr-ready",
    "authority": { "allowedActions": ["prepare-change", "push-branch"], "policyDigest": "..." },
    "confirmationRef": "decision-..."
  },
  "status": "active",
  "outcome": null,
  "nodes": [],
  "intentions": [],
  "recordRefs": [],
  "budget": { "limits": {}, "reservations": [], "consumed": {} }
}
```

权限取当前系统/仓库规则与确认授权的交集；系统放宽不扩大旧契约。无预算确认不自动派发，示例不代表默认授权。
Stage 只是 lifecycleStage 标签，一个阶段可展开多个实际节点；每节点只有一个 executorType（bot/program/human）。
节点字段为 id/kind/lifecycleStage/iteration/attempt、inputRefs/inputDigest、taskRole、executorSelection、
deliverable、requiredOutputs/acceptanceRules/failureRoutes、ticketId/runIds、outputRefs/decisionRefs/status。
程序/人工节点存动作或决定，不伪造 worker Run。参与成员汇总从实际 Run 累积，并披露同 Bot/模型跨角色复用。

### 7.2 验证与候选

每条验证至少包含 acId/acDigest、contractRevision/specDigest、target、environment、verifier、
method/observed/evidenceRefs、result/reason、服务端时间及身份。target 明确候选摘要或提交/部署 id，
environment 记录环境/配置摘要及可用的数据/夹具版本。

result 为 passed/failed/not-run/blocked；系统另算 validity=current/stale/unbound/missing-evidence。
人工 AC 只接受人的授权记录；program 身份由执行器给出，worker 不能自报成程序验证。
附件全量先校验再导入：重复/范围外 AC、错误目标、缺字段均拒绝，不能半导入。
记录只追加；同 id 同内容幂等，不同内容冲突。更正使用新记录关联 supersedes，保留原失败和例外。

按本次授权的验证尝试求值：同尝试冲突则停车，最新尝试失败则失败，新的重验开始后旧通过不能掩盖未验证。
当前通过须版本、环境、验证者和必要证据均匹配；模型报告或评分不能单独证明程序行为。
闸门映射到 AC 需要明确断言/结构化用例结果，不能将一个测试命令泛化成全部 AC 的证明。

候选 manifest 包含 base、所有受版本控制内容/模式、未跟踪新增、删除、符号链接及必要子模块身份。
禁止路径先拒绝，不从 manifest 排除后又提交；完整快照与脱敏展示摘要分开，含敏感信息的产物不外发。
候选冻结后的所有代码/构建输入变更均失效；首版保守重验全部候选检查。规格变化保守重新确认，后续再优化文字改动。
证据生命周期不依赖临时工作树；仍被引用的现场不能清理，缺失、截断和外链失效均显式展示。

### 7.3 状态、意图和恢复

节点：pending → ready → dispatching → running → evaluating → succeeded，分支为 waiting-human、
waiting-external、blocked、failed、stopped；输入变化的成功节点标 stale 并生成新尝试。
工作流：active/waiting/blocked/stopped/completed/archived，outcome 单列 satisfied/accepted-with-exceptions/incomplete。
不以空谓词、归档、人工工单接受或未绑定部署状态判成功。

稳定动作键为 goalId + contractRevision + nodeId + iteration + attempt + actionKind，另绑定 inputDigest。
对节点加串行锁后先落意图/预算，再用 workflowActionKey 查找或创建 Ticket，工单创建时原子写该键。
建单成功、目标回写前崩溃时据键找回；写 Run 预留后启动 worker，未知是否启动不能释放额度再启动。
push/MR 动作意图引用现有 pushRequest/平台 id，复用远端核对；结果未知则等待，不盲目重复外部写。

同状态目录新增可验证的实例所有权与写入 fencing；活动 worker 的归属不明则停放，leaseAt 超时不等于可重跑。
既有 serial/进程内 ticket claim 和 state.close 继续使用；新协议要在 engine 启动派发前取得所有权，
新旧交接在停止确认后完成。损坏/未知 schema 保留备份并阻塞，不重置为空后继续工作。
先写不可变记录再写索引，孤立记录按稳定 id 对账。配置升级/回滚不能当作跨文件事务。

## 8. 五阶段与 Bot 的实际接力

| 阶段 | 节点与执行者 | 复用 | 改造/新增与合格条件 |
| --- | --- | --- | --- |
| 需求 | draft-requirements Bot，可复用 generalist/领域 Bot；confirm 人；必要时文档 change | Bot、report/change、草案/群指令 | 新契约固定来源/范围/AC/授权；已有材料直接引用；关键业务选择由人决定 |
| 设计 | design-solution Bot；可选独立方案审阅；必要时文档 change | 代码阅读、Bot、引用背景 | 方案覆盖 AC、依赖与验证计划；只对关键取舍建人工待办 |
| 开发 | implement Bot；工程检查 program | 原 worker、worktree、gates/有限返工 | 新输入/预算/许可，后处理后准确冻结候选并 hold |
| 测试 | review-code Bot 默认 reviewer；validate-acs Bot/program；人工 AC 的 human 节点 | 后端、报告、检查、人工入口 | 独立 session、准确候选、结构化逐项证据；代码审阅与行为验证分别求值 |
| 发布 | deliver program；可选说明/异常分析 Bot | 原 commit/push/MR/观察 | 候选许可与终点求值；程序发布不强制启动 Bot，不自动获得合并或生产权限 |

交接顺序：执行者返回 → 交付/工作树/附件检查 → 持久产物/版本 → 节点求值 → 按稳定键安排后继。
只有“完成”文字、无附件或错误版本都不推进。信息从持久引用重建，不依赖上一个会话仍存活。

| 失败类别 | 下一动作 | 交接内容 |
| --- | --- | --- |
| 代码缺陷/明确 AC 不满足 | 新 implement 尝试 → gates/候选 → 再验证 | 失败 AC、期望/实际、复现、候选与原证据 |
| 业务歧义/需改规则 | 需求决定 → 新契约修订 → 重做受影响节点 | 冲突、选项/影响、依据、具体问题 |
| 环境/权限/依赖故障 | 等环境或具体人工待办 | 缺少条件、故障证据、已验证与未验证范围 |
| 产物缺项 | 有预算时补交/重试，否则阻塞 | 校验错误与原有效产物引用 |

示例：“修复驾驶舱筛选失效”。需求/简要设计可引用同一仓库文件；generalist 实施，执行器检查并冻结 A；
reviewer 新会话审查 A，程序和必要验证节点逐项取证。若修复生成 B，A 通过失效；证据满足后程序创建可审阅 PR，
确认当前 head 的必需 CI 达成 pr-ready。原工作树、Bot 和 Git 底层复用，节点接力/候选/验证判定是新能力。

M3 的 investigate-change 增加前置报告/关键决定，随后复用 change 路径。
converge 在测试 → 归并发现 → 修复 → 等准确部署 → 定向复验 → 全范围终检中迭代：
发现保存稳定 issue id、AC、复现/证据/类别；复用已有 fingerprint 思路，改造为按现象与业务维度去重，保留拆分能力。
定向复验后在同一部署版本完成全范围终检；版本变化重启终检，不拼接不同版本分别通过的结果。
没有可识别部署或真实环境授权则不开放自动收敛，Oracle EBS/生产操作继续遵守现有禁令。

## 9. 兼容、启用与回滚

| 情况 | 行为 |
| --- | --- |
| 旧目标/工单 | 原执行/验收保留；标历史口径，不补造逐 AC 记录，不改变普通派单优先级 |
| M1 仅验收 | 新目标确认现有提交/部署、规格范围和人工主体，创建 validation-only@1；不自动派单/发布 |
| M2 明确修改 | 显式选择 change@1，复用既有目标入口；契约、候选、独立验证和 PR/CI 都达标后启用 |
| 既有目标接管 | 先停止原推进，新开关联目标/新契约；旧记录作背景，不迁移成当前通过 |
| 暂停/停用工作流 | 阻止新动作，保留现场/事实；旧自动队列不能接管新工单；恢复仍校验版本和余额 |
| 回滚到不识别 workflowRef 的版本 | 先停止/归档新目标、确认 worker 退出和外部动作，再按备份恢复；不能直接删字段让旧控制器接跑 |

M1 使用提交/部署身份；未提交候选在 N04 完成前保持 unbound。M1 的最小验收实例不依赖完整 N01 调度器。
活动模板版本必须保留实现；不支持的版本只读/阻塞，不自动升级。每目标的关键记录有明确归档策略，
不通过清理 operations/evidence 窗口释放仍被依赖的事实。

## 10. 实施任务：每片明确改什么、加什么、复用什么

| 任务 | 分期/依赖 | 复用 | 改造既有文件 | 新增能力 | AC |
| --- | --- | --- | --- | --- | --- |
| T01 验证记录底座 | M1，无 | R04、R06、R10 | evidence.js 的必要规则导出/引用边界 | N02 最小存储/所有权、N03 校验/求值 | 001–003、010、030 |
| T02 目标与人工验收接入 | M1，T01 | Goal 身份、群/待办 | goals.js、engine.js、index.js、repos.js/live-json.js、cockpit 的仅验收投影；M01/02/06/09/12 | 决定/修订/例外及 validation-only 契约 | 004–009、026–027 |
| T03 候选与执行器边界 | M2，T01–02 | worker/CLI、repo、gates、report/change | executor.js 暂停/后处理/恢复入口，worker-tools.js、worker-cli.js 的统一附件，references 背景接入；M04/05/07 | N04 完整候选/验证现场 | 013–016、027、039 |
| T04 节点与可靠接力 | M2，T03 | per-run 参数、探针/选人模型、原节拍/claim/对账 | dispatch.js、engine.js、executor.js、operations 读取与长期累计；M03/10 | N01 change 模板/接力，N02 意图/预算/动作键 | 011–012、018–022、034–038、040、042–043 |
| T05 PR 终点与界面 | M2，T02/04 | PR 查询、GitLab 观察、四页/现有 API | github.js 新增 CI 读取，executor/engine 终点适配，client 详情/投影/配置与路由/状态检查；M08/11 | PR 完成谓词与节点展示 | 017、028–029、031、041 |
| T06 真实最短闭环 | M2，T05 | 本仓库规则与 CI | 按发现补齐以上接入，不改 desktop profile | 真实候选→复核→PR→CI 验收材料 | 032 |
| T07 调查与收敛 | M3，T06 | change 路径、issue/fingerprint、部署观察 | engine 与目标投影的发现归并/环境阻塞/准确部署适配 | N01 增 investigate-change/converge 模板与全范围终检 | 023–025 |
| T08 运营指标 | M3，T07 | metricsView 与 Bot 表现 | engine.js、members/cockpit 投影；M10/11 | 全链事件计时与 usage 覆盖汇总 | 033 |

M1 先完成 T01–02，M2 完成 T03–06，M3 完成 T07–08。N02 通用存储与 M1 基础入口先落地，
节点预算/派发后加；不能让 T01 为了“最小存储”先实现全部自动化。
现有函数若需导出/拆分以供复用，该导出本身属于改造，必须有原行为不变的回归断言。

## 11. 验证与完成标准

已有测试用于保护复用边界；新增断言验证新契约，不能只跑旧测试宣布新需求已满足。

| 范围 | 已有证据位置 | 需补的验证 |
| --- | --- | --- |
| 目标/AC | [goals.test.js](../../lib/live/goals.test.js)、[engine-goals.test.js](../../lib/live/engine-goals.test.js) | 新旧写源分流、规格/部署变化、同仓新旧排队、归档与成功分离 |
| 派单/Bot | [dispatch.test.js](../../lib/live/dispatch.test.js)、worker-bot/后端测试 | 节点优先级、显式失效停车、候选范围、节点缓存、独立 Run/session、旧单行为不变 |
| 执行/发布/恢复 | [executor.test.js](../../lib/live/executor.test.js)、[repo.test.js](../../lib/live/repo.test.js) | postGates 修改后重验；hold 无提交推送；publish/answer/release/revise/checkpoint/merge-repair/auto-merge 无绕过 |
| 工件/报告 | [evidence.test.js](../../lib/live/evidence.test.js)、[references.test.js](../../lib/live/references.test.js)、worker/CLI 测试 | DSH/CLI 同 schema、临时清理后证据可用、错误目标/缺附件不通过、完整新文件候选 |
| API/人工 | [api.test.js](../../lib/live/api.test.js)、群命令测试 | 服务端 actor、旧 revision、重复 request、跨目标/迟到群指令、不可豁免项和原始失败保留 |
| 窗口/预算/崩溃 | operations/executor/engine 相关既有断言 | 使用完整 Run；超过 100/500/20 窗口仍有累计/证据；预留/启动未知、建单后未回写、旧进程仍活着、损坏台账停车 |
| 终点 | GitHub/GitLab/执行器测试 | 只认准确 head/merge/build；CI 缺项/未知/分页；指纹观察不冒充准确部署；人工工单接受不短路 |
| 界面 | [render-check.mjs](../../scripts/render-check.mjs) | 五阶段/节点/选人原因/过期/例外/历史、键盘/窄屏及可用动作；保留原导航 |

每片按 AGENTS.md 跑必需项目闸门，行为变化补断言；原型、客户端构建产物及设计生成契约按实际 UI 改动同步。
M2 用本仓库一个受控真实缺陷验证 pr-ready，不自动合并/安装。M3 必须在有权限且能识别版本的真实 UAT 验证收敛。
本地自动化、合成 fixture、Oracle 编译、页面可达性不代替真实业务 UAT 或发布签收。

文档阶段的校验仅检查需求覆盖、源码引用、字段/示例一致和原项目回归；上表新行为仍待实施验证。
文档入口见[文档导航](../README.md)。功能实际交付后同步[页面说明](../pages.md)和[快速开始](../quickstart.md)。
