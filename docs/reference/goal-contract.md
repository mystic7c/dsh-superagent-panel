# 现有目标兼容契约

本文件记录当前内嵌目标入口的兼容语义和回归检查依据。产品行为与分期见 [产品设计](../product-design.md)，新版页面、协作链和动效见 [UI/UX 设计规格](../ui-redesign.md)。实际持久化和投影分别核对 `lib/live/goals.js`、`lib/live/engine.js` 与 `client/src/cockpit.js`。

## 对象与身份

目标保存稳定 id、范围、仓库/环境、规格引用、策略、运行阶段与工作流关联。工单和 Run 保留各自身份，接手通过前后尝试关联追溯。新目标编号核对当前索引及工作流目录高水位，停止、归档和恢复按实际许可执行。

目标状态、停止标记、阶段、工作流节点及工单状态分别承担各自语义。旧记录缺少字段时保留历史与待核对信息，当前有效状态由服务端投影给出。

## 投影与动作

`GET engine/goals` 提供目标投影和关联队列，界面展示当前契约、条件、证据、下一步、需要你及可用动作。读取时间与最近有效推进分别可辨，目标和工单详情保持相同身份与候选引用。

目标投影的 `collaboration` 字段记录目标接入的协同摘要：新 Host 无协同时为 `null`，接入后为
`{id,status,coordinator,policy,taskCount,openTaskCount,instanceCount,latestEvent,latestConclusion}`，
其中 `latestEvent.at` 与 `latestConclusion.at` 由事件/结论的 `at ?? createdAt ?? updatedAt` 归一化，`instanceCount` 按
`scope.collaborationId` 等于当前协同统计。旧 Host 完全省略该字段，客户端据此整块不渲染并保持旧界面；仅显式 `null` 才显示空态。
仓库协同配置位于 `workflow.coordination`（`enabled` 与 `policy`：`autoStart/autoRun/autoDispatch/autoAcceptConclusion/autoWake/autoAdopt`）以及
`workflow.nodeRoles` / `workflow.stageRoles`；自动接入时目标 `autonomy` 与仓库配置取更严格交集（布尔 AND，`autoAdopt` 取交集），
内置岗位包括协调、调查、实施、审阅四类，节点显式映射到内置岗位不会被误判为 `blocked`。

| 动作或入口 | 兼容语义 |
| --- | --- |
| `goal.open` / `goal.cancel` | 按当前草案/排队目标的状态和许可启用或取消，身份不复用 |
| `goal.stop` / `goal.close` | 停止推进或收口，保存原工单、运行与证据，实际退出继续核对 |
| `goal.delete` | 仅已停止/排队（可含 blocked）目标：需 `confirm: true` 与 `requestId` 幂等；有运行中工单先拒绝；级联收口工单、归档工作流台账、关闭协同/实例并清理提醒后写删除审计 |
| `goal.range` | 按当前状态修改范围和限制，已有契约/候选变化由工作流校验 |
| `correction.create` | 持久补充或否定意见，生效范围与下一步读实际投影 |
| `ac.confirm` | 在当前身份、权限与版本规则下记录 AC 决定及证据 |
| `workflow.confirm/decide/accept/retry/resolve-finding` | 候选、例外、签收、重试及发现处理，参数与回执见快速开始 |
| `spec.ask` / `spec.nudge` / `spec.draft` / `method.init` | 实际发送、催办、建立起草任务或方法初始化（Method Pack）任务；创建与幂等复用、范围修订分别报告，`method.init` 响应附带方法快照 |
| `ticket.stop` | 工单停止请求与实际确认分开；`ticket.pause` 尚无独立路由 |
| `notes.save` / `repo.probe` / `settings.save` | 分别使用现有笔记、仓库探测和配置动作的接口与许可 |

动作说明和当前错误语义见 [快速开始](../quickstart.md)，精确候选读取、停机保护、退出未知时的运行占用及后端额度耗尽按该入口实际实现核对。
`POST engine/repo/:id/probe` 在保留 `level`、`gaps`、`acCount`、`specsPath`、`error`、`nextAction` 等旧字段的同时，返回 `method` 合规报告（`profile`、`digest`、`mode`、`specKind`、`probeLevel`、`risk`、`allowHighRisk`、`gaps`、`error`、`checks`），错误路径相对仓库根目录。

## 统一决定请求与竞争守卫

目标决定（AC 确认、契约/候选确认、节点改派/重试、发现处理、例外与签收、计划采纳/拒绝/修订）
经 `lib/live/decision-request.js` 归一化为统一请求身份：`{version:1, goalId, action, snapshot, contentDigest, requestKey}`。
`snapshot` 按动作携带修订/候选/目标/计划修订/旧回复码/发现摘要等期望快照；`contentDigest` 只覆盖目标、动作、
快照与规范化后的决定语义，不包含操作者、来源、群消息或传输时间。面板、群回复与 API 对同一目标同一请求键的
同语义决定得到相同摘要，服务端注入可信操作者与来源，请求体声明的 `goalId`/`targetGoalId` 与路由目标不一致时拒绝。

每个状态目录通过 `lib/live/decision-lock.js` 的跨进程文件锁（进程内队列 + 锁文件，过期/死进程自动回收）串行化
决定写入；共享登记 `decision-requests.json` 记录 `pending/committed` 请求键、目标、动作、摘要与首次回执。
串行边界内先查登记：

- 同键、同目标、同动作/摘要且已提交：直接返回首次回执（`replayed: true`），即使领域快照已前进；不重复写台账或执行副作用。
- 同键异内容：409（`decision.request-conflict` 或入口既有冲突码如 `coordination.request-conflict`），不改业务状态。
- 请求键曾绑定其他目标：409 `decision.cross-goal`；请求体伪造目标：409 `decision.goal-mismatch`。
- 新键携带过期修订/候选/目标/发现或计划旧码：由对应台账返回 409 并归档；缺失快照或错误请求不登记为已提交，可用修正后的请求重试。

拒绝与冲突追加写入 `stale-decision` 归档（统一 `requestKey`、`action`、`contentDigest`、`reasonCode`，
保留既有 `key`/查询兼容），不覆盖首次生效回执；业务决定原件与索引仍在各自台账（`goals.json`、工作流台账、
`coordination` 台账）事务内落账。计划采纳等副作用仅在首个 `applied` 路径执行，重放与并发输家只返回已处理/冲突回执。

## 规格读取

用例规格使用编号、标题、场景、动作、预期、证据类型六列表，示例见 [C1 候选审阅规格](../specs/use-cases/c1-candidate-review.md)。当前解析、编号和位置诊断由 `lib/live/specs.js` 维护，错误保留文件与行号；默认编号规则接受多段编号（如 `AC-AGENT-DEL-001`），仓库可用 `specs.idPattern` 覆盖。探测读取集成分支 `origin/<baseBranch>` 的已提交规格树，只有该 ref 不可用时才回退本地工作树；缺列数据行会按实际列数与六列契约报错，起草工单正文会列出全部缺口与编号规则。程序证据、规格 digest、候选和部署绑定见 [快速开始](../quickstart.md)。

## 页面必须表达的状态

`empty`、`loading`、`host offline`、`queued`、`bootstrap`、`blocked`、`stopped`、`spec-missing`、`spec-parse-error(file:line)`、`ac-unknown`。

自举、缺规格和解析错误分别说明所缺材料。未知证据保持未知。停止请求受理、实际退出与重新执行资格分别呈现。旧目标和当前工作流使用各自有效契约，页面布局与交互按 UI 规格落实。

## 需要你原因码

**`needsHumanKind`**，共 12 种：
`none | stopped | repo-missing | spec-missing | spec-incomplete | spec-parse-error | round-limit | ticket-limit | spec-drift | ac-confirm | ac-unknown | workflow-human`。

`needsHuman` 表达是否需要介入，`needsHumanReason` 给出具体原因。`workflow-human` 等待工作流决定时也进入需要你。工作流目标只有确认被测版本后才把未决人工 AC 报为 `ac-confirm`（绑定候选前人工结论不可记录，不进入待办）。原因码与 `lib/live/goals.js` 的 `NEEDS_HUMAN_KINDS` 一起由 `scripts/check-states.mjs` 核对。

## 兼容与新界面接线

现有 `participants` 可能仍是 Bot 快照，新协同的岗位定义、实例和 Run 按产品设计区分。工单集合与成员/阶段分组同源，确定的交接方向需要实际交接记录。当前原型的播放和补证是模拟行为，正式 UI 使用有效事实与实际动作。

[目标入口测试](../../lib/live/engine-goals.test.js)覆盖兼容动作和投影，[状态检查](../../scripts/check-states.mjs)保留状态标记与原因码核对。新版交付按 [产品设计 §11.4](../product-design.md#114-前后端联合交付与-ui-切片)联合验收。
