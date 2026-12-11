# 快速开始

把一个空状态的面板配成能自动接单的执行器，通常十分钟以内。本页按顺序给出步骤、每一步的验证方式和排障与常见卡点。

## 0. 前置条件

| 需要 | 用途 |
| --- | --- |
| DeepSeek Harness（含 Web UI） | 宿主，插件跑在里面 |
| Node.js ≥ 22 | Host 半与构建脚本 |
| `octo-cli` 可执行 | 读群消息、回群 |
| 一个有 bot 的 Octo 群 + bot token | 消息来源 |
| 仓库的本地 clone | 执行器在里面开 worktree 改代码 |
| GitLab PAT（`api` 或 `read_api`） | 观察 CI；要写 MR/合并则需要 `api` + 写权限 |

## 1. 保存 Octo token

设置 → 来源 → Octo token → 粘贴并保存。token 写入本机 token 文件（权限 600），面板不回显。
保存后可用「检查新消息」验证是否有效。

## 2. 添加监听群

设置 → 来源 → 「从群列表选择」，或手工填写群 chatId。添加后选择该群接单的仓库并保存绑定。

## 3. 配置仓库

设置 → 仓库 → 「添加仓库」，填写：

- 仓库 id 与显示名称；
- 仓库类型（Web / Oracle EBS 等）与本地路径（必须是已存在的 clone）；
- GitLab 地址与 project 路径、基础分支与目标分支；
- 验证方式（人工验收 / Web UAT）、验收方式（部署后验收 / 合并后验收）；
- 可选：UAT 地址、健康检查地址、设为默认仓库。

保存后在新卡片上保存该仓库的 GitLab token。闸门命令、worktree 等更细的字段仍在 `live.json` 中补，
设置页提供「复制路径」与示例配置。

## 4. 打开引擎

设置 → 来源打开「启用引擎」并保存；设置 → 运行打开执行器，按需开启自动执行。
引擎第一次轮询会初始化游标，不会回放历史消息。

## 5. 验证链路

1. 点顶部「检查新消息」做一次试运行——只读取并评估，不写入状态、不建工单。
2. 在群里发一条明确请求（"把 X 页面的 Y 改成 Z"），概览 / 触发 / 执行会出现对应记录。
3. 也可以在执行页「手工建单」跳过群消息，直接验证执行器与闸门。

## 状态与配置

状态目录默认 `~/.dsh/superagent`，可用环境变量 `DSH_SUPERAGENT_STATE_DIR` 覆盖。

| 文件 | 内容 |
| --- | --- |
| `live.json` | 运行配置（权限 600）。手工改过之后在设置页点「重载配置」 |
| `live-state.json` | 引擎记录，勿手改；`runs` 只存索引行 |
| `inbox.json` | 待办项与已读/已解决状态，可删，重启后按 `live-state.json` 重建 |
| `signal-log.json` | 原始信号与判定；payload 7 天后清空 |
| `operations.json` | 运行台账（steps / trace / gates / report / checkpoint），保留最近 500 条 |
| `acceptance.json` | 每个工单的验收轮次与逐项检查、人审决定 |
| `runs/<runId>.report.jsonl` | worker 报告流，运行结束后并入 `operations.json` |
| `live-history/` | 每次写入前的配置快照（保留 30 份，可在设置 → 变更历史回滚） |
| `octo.token` / `gitlab-*.token` | 令牌文件，权限 600，面板不回显 |

插件没有演示种子：首次启动就是空状态。以前那个「演示管理层」和它的 `/demo/reset` 路由已在 0.9.6 删除。

## 排障与常见卡点

下面先列最常见的中断点，再单独说明两件容易误读的事：独立复核的现场，以及工作流收口后的目标状态。

### 常见卡点

- **群消息不进面板**：先确认「启用引擎」已保存、监听群里包含该群、发送者在允许名单内（或开了「允许任意人类」）。
- **有记录但不建单**：看触发页的评估原因——可能是规则判为忽略，或模型认为请求不明确。
- **执行器不动**：设置 → 运行里看执行器是否开启、是否处于暂停，以及仓库的本地路径是否可写。
- **闸门一直等**：闸门失败会停在「等人放行」，详情页可以重试该闸门或终止。
- **改了 `live.json` 没生效**：设置页点「重载配置」。

### 独立复核只在冻结候选的现场执行

工作流的独立复核节点（模板里 `independent: true` 的复核）不读实施者的工作树，只读实施节点冻结下来的候选。控制器派单时把上游节点输出里的 `outputs.candidate` 写进复核工单的 `workflow.candidate`；执行器据此在状态目录的 `validation-scenes/` 下建一个独立工作树，把 HEAD 固定在候选提交上，并把现场记进 Run 的 `validationScene`：

- `validationScene.commit`、`validationScene.tree` 应等于冻结候选的 `commit`、`tree`；`candidate` 是候选 id（`cand_…`），`baseSha` 是候选冻结时的分支基线。
- 复核 Run 的 `worktree` 指向该现场，`baseSha` 是候选提交（复核以候选为基线，不是分支 base）；复核者改动的文件留在现场，不影响实施工作树。
- 复核结束后会再比一次现场树与 `candidate.tree`；不一致或比对失败时这次结论作废，不能作为该候选的证据。

缺候选时不会退回普通工作树：控制器把复核节点停在 `waiting-human`（面板节点状态显示「等人工决定」）并拒绝建单；如果工单已经存在，执行器也会以 `candidate_failed` 拒绝执行。这时需要先让上游节点重新产出冻结候选，再对复核节点点「重试节点」。

`validationScene` 目前不在面板里展示，核对时看状态目录下的 `operations.json`（运行台账，保留最近 500 条完整 Run；`live-state.json` 的 `runs` 只是索引行，不含现场字段），或请求 `GET /superagent/api/engine/ticket/<ticketId>`，从返回的 `runs` 里读。不要用面板 Run 卡片里有没有现场字段来判断复核是否合规。

### 闸门与部署后验证如何为 AC 提供程序证据

工作流不会把「测试命令退出 0」当成全部 AC 的证明。要让闸门或部署后验证为某条 AC 作证，必须在 `live.json` 里明确声明它负责哪些 AC，并让命令输出结构化的逐 AC 结果：

```json
{
  "gates": [
    { "name": "backend", "command": "cd ebs && mvn -B -ntp test", "acIds": ["AC-ORD-001", "AC-ORD-002"] }
  ],
  "workflow": {
    "enabled": true,
    "template": "converge",
    "fullVerify": [
      { "name": "uat-ac", "command": "npm run verify:uat", "acIds": ["AC-ORD-003", "AC-ORD-004"] }
    ]
  }
}
```

命令输出里要有一个 `json` 代码块（最后一个生效）：

```json
{"acResults":[{"acId":"AC-ORD-001","result":"passed","observed":"42 tests passed"},{"acId":"AC-ORD-002","result":"failed","observed":"缺货未提示"}]}
```

- `result` 只能是 `passed / failed / blocked / not-run`；声明了 `acIds` 的闸门通过却没给某条 AC 结果，会按闸门证据契约失败停车。
- 执行器把命令输出持久化到状态目录 `artifacts/`，并在工作流台账写 `verifier.kind=program` 的验证记录；记录绑定冻结候选（闸门）或部署 target（`fullVerify`）、契约修订、规格摘要、AC 摘要和环境。
- 自动生成的闸门与 `fullVerify` 记录同时固定保存文件的 `evidenceSha256` 与 `evidenceBytes`。工件名带内容摘要，冲突报告不会覆盖原件；即使文件仍存在且长度相同，内容摘要不符也显示证据不足。该摘要只对应保存的输出工件，命令日志本身仍有输出长度上限。
- `人工` AC 不能由程序命令作证；它们仍要人在面板确认或导入人工记录。
- `converge@2` 在定向复验后增加 `full-verify` 程序节点：按 `workflow.fullVerify` 在部署后执行命令。没有配置、覆盖率不全或结果未通过时，终检停在人工/等待，不会拿部署前的旧汇总收口。`converge@1` 的已运行台账保持原节点表。
- `fullVerify` 命令必须正常退出（退出码 0）、未超时且未停止。结构化结果须对声明的每个 AC 各报告一条有效结果；重复、未声明、缺失或无效条款会拒绝整份报告，不写入部分通过证据。有效的失败断言仍保存为失败记录，命令异常与条款断言失败分别处理。
- `converge@2` 的全范围验证还要求可核对的部署批次：部署 ID、流水线/部署 Job，或准确环境/构建/平台完成记录。轮询 `at`、URL 或可达性不代替部署发生记录。程序证据及节点输出保存 `deploymentKey`；命令期间或终检时批次变化，旧结果保留，重新做定向复验与全范围验证。旧台账缺批次身份时先重新核对部署，不从轮询时间推造。人工/外部观察的完整批次身份校验仍属于待完成的 C3 范围。

验证命令可从 `SUPERAGENT_AC_DEPLOYMENT_KEY` 读取本次预期批次键，输出工件也保存该键。控制器核对的是宿主当前部署记录；它不能自行证明 UAT 已被其它交付替换或真实服务运行版本，验证脚本和真实 C3 验收仍须核对实际环境。

风险例外只覆盖已审阅的准确失败。工作流 AC 投影中的 `failureDigest` 标识这份失败记录；`workflow.decide` 须带 `expectedFailureDigest`，面板还带打开决定时的 `expectedRevision` 与 `expectedTarget`。新失败、规格/契约或候选变化后，旧决定返回 409，刷新并重新审阅。历史例外不会自动接受新失败；升级前没有失败摘要的例外仍保留历史，但需重新确认才可支持当前收口。已收口目标不能追加例外。

默认 `validation-only` 在候选确认和逐 AC 检查后，单独显示「签收验证报告」。填写实际核对说明后签收当前契约、候选与证据快照；旧页面、缺件、失败或并发新增记录须先重新核对。`workflow.accept` 要求 `expectedRevision`、`expectedTarget`、`expectedAcceptanceDigest`、`requestId` 和 `note`，相同请求可安全重放。签收的声明终点是 `report-delivered`，不代表已合并或部署；普通归档不产生签收。当前生效签收查工作流 `signature` 及 accept 节点的决定引用，不能仅凭历史里一条签收意图判定已生效。

### 调查与设计报告的角色 schema

`change@3` 在契约确认后先派设计节点；`investigate-change` 先派调查节点。两类报告不是「有正文就通过」，必须带结构化结论：

```json
{"problems":["需要查清的问题"],"options":["互斥业务选项与取舍"],"evidenceRefs":["代码/用例/日志"]}
```

```json
{"acIds":["AC-ORD-001"],"risks":["候选漂移","依赖不可用"],"steps":["冻结候选","独立复核"],"verification":["gates","AC-ORD-001"]}
```

- 调查报告（`investigate`）缺 `problems/options/evidenceRefs`、设计报告（`design-solution`）缺 `acIds/risks/steps/verification`，节点会按「报告不合角色 schema」停在执行问题，要求重试；不会用自由文本猜下一阶段输入。
- 设计节点只出结论、不修改工作树；设计报告同样写成权威工件，实施节点从任务包读取。关键业务取舍仍由人在调查后确认。
- `change@2` 已运行的台账不受影响；新目标默认 `change@3`。

### 完成之后：目标显示「已完成」，终点分三种

全部节点成功后，控制器把工作流台账置为 `completed` 并记录实际到达的终点；目标随即被置为 `done`，目标详情头部状态标签显示「已完成」，目标离开活动集合并释放同仓库队列。验证台账头部同时出现「终点：…」，取值互不等价：

| 终点 | 标注 | 含义 |
| --- | --- | --- |
| `pr-ready` | PR 可审阅 | 必需检查通过、可以评审；尚未合并或部署 |
| `merged` | 已合并 | PR 已合并；仓库按「合并后验收」时即算达成 |
| `deployed` | 已部署 | 已部署；部署后验收仓库的达成条件 |

没有 PR 终点的模板（如纯验证）回退为 `completed`，标注「验收完成」——它只说明工作流收口，不声明合并或部署。

「已完成」只是工作流收口的结论，不等于部署验收通过。目标详情的「完成条件」里，部署条件仍按终点判定：`pr-ready` 是「未达成：工作流终点：PR 可审阅（必需检查通过），尚未合并或部署」；`merged` 在部署后验收的仓库是「已合并，尚未部署」；`deployed` 才是「已部署」。看到「已完成」与条件「未达成」并排时，先核对终点，再看 AC 结论——两者不是同一件事。

终点优先取 `pr-ready` 节点的 `outputs.endpoint`（或交付节点的 `outputs.delivery`），其次取交付工单的 `merged` / `deployed` 状态，最后按模板回退；验证台账的 `outcome` 是 AC 评估结果，与 `endpoint` 分列，不能拿一个当另一个。

### 按目标限制读取

宿主负责登录认证；面板另支持宿主管理的 `<stateDir>/goal-access.json`。未配置时沿用宿主登录权限。配置后，在 `goals` 中列出需要限制的目标，以宿主认证的 Peer ID 为允许读取的会话；空数组拒绝所有会话。未列出的目标仍沿用宿主权限。

```json
{"version": 1, "goals": {"G-000002": ["允许读取的宿主 Peer ID"]}}
```

已登录会话请求 `GET /superagent/api/engine/access`，带 `x-superagent-request: 1`，可取得自身 `peerId`。管理员核实身份后在本地文件授权，建议用临时文件加原子重命名更新；HTTP API 不提供修改授权的能力。Peer ID 标识宿主接纳的会话，不是账号：普通浏览器登录可能共享 owner Peer，`/connect` 的 API 会话各有 Peer；不能用此机制区分共享 Peer 的用户。需要分别授权时使用不同的已认证 Peer。

每次请求及发送响应前重新检查文件。权限收紧立即约束仍有效的旧登录会话和旧链接：目标、其工单、差异、证据、运行入口返回 404；搜索、状态、全局列表、笔记、转录等可能跨目标的接口，在任一目标不可读时整体返回 403。因此当前受限会话适合通过已授权的目标链接访问，完整驾驶舱仍需全目标权限。错误策略返回 503 并拒绝数据读取；宿主未传入 Peer 时拒绝访问。删除文件恢复宿主登录权限，部署限制时须保留该文件。响应禁止缓存，已下载到本地的内容不在服务端撤权范围内。

### 停止 Run 未报告 token 用量

台账保留已报告用量，不把缺失数据补成零。任何已消费或退出未知的尝试缺少可信用量时，目标冻结全部剩余 token 额度；`budget.tokenAccounting` 为 `conservative-hold`，`tokenHold` 为冻结量，`availableTokens` 为 0。没有配置上限时仍阻止新增尝试，冻结量为 null（未知）。增加上限或重启不会解除冻结。原运行、报告、候选和交付链接可继续审阅，已报告计数与未知记录均保留。

后续只有可核对到原尝试的后端用量或明确未启动证据才能用于对账；不能通过把未知写成零、删除预留或重复运行绕过限制。这里的冻结是额度控制，不是对后端实际账单的估算。
