# 执行声明与服务验收

面板仓库设置中的 `workflow.execution` 描述运行环境。声明由管理员维护。请使用项目已有的启动命令。运行检查不需要在目标项目提交任何专用文件。

```json
{
  "profiles": {"default": {"backend": "dsh"}, "review": {"backend": "codex"}},
  "bindings": {"review-code": "review"},
  "service": {"start": ["node", "server.cjs"], "port": 43127, "health": "/"}
}
```

空声明使用默认执行配置。需要本地服务时必须提供命令参数数组、端口和可用的健康检查。声明只放非敏感值。启动命令运行在本机，须提前确认项目代码可信、服务自身不会写入受保护环境。进程环境过滤无法隔离本机文件系统。

## 无规格目录的只读目标

在 UAT 环境选择持续模式，填写目标描述及预期响应文本。保持范围为空，关闭自主推进和其他验收授权。Host 冻结所选分支，显示服务身份、预检、GET 检查及回收步骤。确认时若候选或声明变化，需要重新预览。

本检查要求健康地址返回 HTTP 200，UTF-8 正文与预期文本完全相同。仅记录响应摘要、状态、提交和资源释放结果。失败或清理未确认时停止。端口被占用时不接管已有进程。禁止把凭据或个人信息填入预期响应。

## 岗位与实例

在仓库设置中为各 taskRole 绑定执行配置。实例工作流的权限取决于交付类型与结构化岗位能力。通过 GET engine/repo/仓库编号/execution-preview 查看后端解析结果。知识引用指向插件状态目录下的 project-knowledge/仓库编号/引用名.md。只读检查不使用账号，不进行备样或业务写入。

## 复用已有服务

使用 `{"origin":"https://uat.example.org","versionPath":"/version","health":"/ready"}` 作为 service。版本地址应为已有的纯文本提交号接口。Host 在读取响应前后各校验一次，不向服务附加凭据，不跟随重定向，不接管或停止外部进程。没有合适的版本接口时使用本地启动声明。

运行 `node scripts/isolated-verify.mjs --inspection` 可在临时 DSH 中验证两个后端配置下的同一条程序路径。它不会调用模型，也不能证明 CLI 自身的隔离性。

## 隔离只读验收

在面板的仓库执行声明中开启 Agent 复核。以下示例以已有服务的订单状态为检查项。预期文本填写 settled，运行环境选 uat。项目仓库无需增加配置、脚本或插件。

```json
{
  "profiles": {"default": {"backend": "claude"}},
  "agentReview": true,
  "resources": {"credentials": ["fixture-reader"]},
  "service": {
    "start": ["node", "server.cjs"], "port": 43127,
    "health": "/", "checkPath": "/orders/1", "field": "order.state"
  }
}
```

health 用于就绪检查。checkPath 为固定 GET 路径，省略时使用 health。field 支持对象键和数组下标，用点分隔，终值必须为字符串。省略时校验全文。管理员应只配置可信启动命令及无副作用的读取接口。

复核使用 bindings.review 或 default。claude 通过 Anthropic Messages 协议，codex 通过 OpenAI Chat Completions 协议。Host 从对应的 ANTHROPIC 或 OPENAI 环境变量前缀读取 _MODEL、_API_KEY 及可选的 _BASE_URL，Anthropic 也支持 _AUTH_TOKEN。实际模型由 Host 配置决定。未配置、使用本地工具预设或指定其他后端时拒绝预检。模型没有 CLI、文件或网络工具。第一轮只能申请读取已声明的结果，第二轮仅获取状态码和两个 SHA256 摘要。Host 独立复算，两者均通过且释放成功才完成。

租约按插件状态目录隔离，覆盖服务环境、工作区、端口及凭据引用。引用仅用于互斥，不会登录账号。无法确认服务退出时保留租约，需核实进程和工作树后处理。禁止通过工单直接启动验收 CLI。执行 `node scripts/isolated-verify.mjs --inspection --agent` 使用临时 profile 和本地样例服务调用真实模型。

## 第五批 · 授权变更和恢复

管理员在面板的 workflow.execution 中定义可操作的资源。下面是隔离验证使用的声明。业务仓库不需要增加接入代码、配置或规格目录。真实服务已有接口与这些能力不符时，保持只读。

```json
{
  "profiles": {"default":{"backend":"claude"}},
  "agentReview": true,
  "service": {
    "start":["node","server.cjs"], "port":43127,
    "health":"/", "checkPath":"/orders/1", "field":"order.state"
  },
  "changes":[
    {"phase":"prepare","action":"enable","path":"/config","value":"on"},
    {"phase":"execute","action":"select","path":"/selection","value":"first"}
  ],
  "checks":[{"path":"/summary","expected":"once"}]
}
```

创建 UAT 目标时填写主检查预期值，例如 settled。默认只读。勾选授权后核对预览中的候选、资源路径、目标值、保留理由和检查项，再提交。目标、授权和候选版本绑定。配置变化需重新预览。模型只比较状态码和摘要，Host 负责写入和判定。没有允许模型自行生成操作计划。

| 阶段 | 行为 |
| --- | --- |
| 预检 | 锁定环境、工作区、端口及凭据引用。先读取全部资源，按资源协议获取基线值和版本。 |
| 准备 | 已满足的共享配置不写入，变更一次后可供多项检查使用。 |
| 执行 | 每个路径只可声明一次。同一个 action 可以关联多个路径，每条记录独立核对。执行前已经满足的状态不能作为执行证据。 |
| 验收 | 使用独立 GET 检查，最多一个主检查和七个附加检查。逐项保存状态、摘要、模型判断。 |
| 恢复 | 按变更的逆序恢复，重新读取核实。显式声明 retainReason 时保留已确认的记录，业务失败时该授权仍生效。 |
| 释放 | 核对服务身份后释放本目标的实例和租约。业务通过、恢复确认、资源释放三者缺一不可。 |

### 接口前提与故障处理

文本协议仅适用管理员确认具有以下语义的现有接口。读取返回 HTTP 200、强 ETag 和非敏感 UTF-8 文本。PUT 必须原子执行 If-Match 条件更新、识别 Idempotency-Key，并在后续 GET 返回最后一次写入的 Idempotency-Key 与新 ETag。声明最多包含 16 个不同路径。禁止配置包含密码、令牌、身份数据的资源。端点是否落实条件写入需要由服务提供方保证，单凭读取无法证明。

Host 将每个目标的变更记录写入插件状态目录 inspections/目标编号/changes.json。写入前持久化意图，写后丢失回执时回读请求标识和值。无法确认时不重发业务写入。停止、授权撤销及失败时优先恢复。重启只执行对账和必要补偿，中断目标保持阻塞。外部改写、原服务身份不明或无法确认恢复时，核对台账中的 path、key、undo、state 和实际业务记录，不以重新派单代替对账。仅在能核实原服务和资源归属时执行恢复。

使用 node scripts/isolated-verify.mjs --inspection --agent 运行隔离验证。临时服务模拟写入成功后丢失回执。正反例均需确认两个资源恢复、两项检查共享一次配置，且工作树和端口已释放。

## 第六批 · 自主验收规划

使用已配置的隔离推理服务和项目已有的接口。管理员在面板仓库设置的 workflow.execution 中启用 agentReview，并声明 planning。下面的片段与第五批的 service、profiles、changes 同级。git 指向候选提交里已经存在的普通需求文件，没有材料时可用空数组。不要为接入面板向业务仓库增加文件。

```json
{
  "agentReview": true,
  "planning": {
    "observations": [
      {"path":"/shipment/1","field":"shipment.state","description":"发运状态"},
      {"path":"/summary","field":"","description":"共享配置启用次数的文本摘要"}
    ],
    "sources":[{"git":"requirements.md"}]
  }
}
```

1. 新建 UAT 目标，填写自然语言目标，勾选 Agent 规划。按需勾选本次允许变更。不要同时填写另一套 AC 范围或授权。
2. 目标文本、管理员声明的观察能力、授权内的变更和材料正文会发往 Host 已配置的模型。只允许提供可发送的非敏感文本。可声明最多六份材料，每份最多 8192 字节。外部来源用 url 和 sha256 两个字段，要求 HTTPS、无认证信息、无查询参数、禁止重定向。模型不能选择新地址。
3. 预览显示来源编号与摘要、模型、检查条件、方法、预期、证据类型及变更。核对实际业务覆盖后确认。Host 仅接受已声明的观察项和操作，逐项要求 GET、HTTP 状态与 SHA256。所有声明的观察项均须覆盖，每份来源均须被引用。语义完整性仍需通过预览核对。
4. 开单时重读来源，核对提交和计划摘要，不重新调用规划模型。改变授权、声明、版本或来源后须重新预览。Agent 只能从已有操作中选择，Host 统一控制预检、条件写入、回读、恢复和资源释放。
5. 每个条件单独归档到插件状态目录 inspections/目标编号/proof。清单引用原件的 SHA256。Host 用原件重新计算结论，已完成目标重载时会自动重建损坏的 report.json。缺少原件、摘要不符、来源或执行实例不一致时阻塞，不重复执行写操作。

跨版本补验沿用已有验收台账的逐项核验入口。只在 Git 树一致、环境与方法一致、操作状态明确、原证据可复核时继承未受影响的条件。自主规划目标不会自动借用其他目标的通过结果。不同 Git 树需重新验证。部署判断要求匹配的构建树、父提交、分支、环境及成功的流水线和部署作业。

隔离验证使用 node scripts/isolated-verify.mjs --inspection --agent。临时发运服务验证正反例、写后回执丢失和资源释放。外部 HTTPS 来源使用自动化测试替身。

## 第七批 · 按需协助和报告复核

仓库执行配置保存在面板中。项目继续使用已有的服务、接口和材料。下列字段属于面板的 workflow.execution。

```json
{
  "assistance": {
    "mode": "on-demand",
    "roles": ["role-builtin-investigator", "role-builtin-reviewer"],
    "approval": "policy",
    "timeoutMinutes": 5
  }
}
```

- off 关闭协助。缺省按 off 执行。specialist 只允许 L1。on-demand 同时允许 L1 和 L2。废弃的协同开关不能保存。coordination.policy 约束组队后的动作。
- 普通工作流按执行节点请求派单。已加入协同的节点不再发起嵌套协助。只读节点明确退出且失败原因为超时或无进展时，Host 可发起一次 L1 诊断。退出未知、权限不足或写入结果未核实时先处理原问题。
- 隔离验收要求配置 agentReview 和自主计划。自动协助须有 policy 授权。父 Agent 提议索引范围，单项独立核查使用 L1，多项独立核查且需要汇总时使用 L2。Host 将各项状态和摘要分发到独立无工具推理上下文。L2 另启一次协调推理，父 Agent 收回结论，再由 Host 对照原件裁定。每个检查、独立核查和协调者都占用一个计划预算名额。按需推理记录绑定在 inspection.help，生命周期随验收管理，不创建普通工单。
- 在驾驶舱选择“复核原报告”可从证据原件重算。证据缺失时按摘要找回原件，再点“核对缺失证据”。缺失、串用或损坏时维持阻塞。选择“重新核对恢复冲突”会核对原服务、租约和变更所有权，只允许符合条件的恢复操作，禁止重新备样。
- 使用 node scripts/isolated-verify.mjs --inspection --agent 在临时 DSH 验证。该命令使用已配置的推理服务，分别验证 L2 汇总、L1 反例、关闭协助、证据丢失与找回、重启和残留资源。普通工单执行器的测试单独运行 node --test lib/live/workflow-e2e.test.js lib/live/goal-collab-attach.test.js lib/live/workflow-run.test.js。

## 发布包复验与外部记录

隔离验证使用解包后的同一目录。设置 SA_VERIFY_BUNDLE 为解包目录，SA_VERIFY_PROJECTS 为本机测试声明文件，运行 `node scripts/isolated-verify.mjs --inspection --agent`。验证脚本只在开发仓库提供，发布包不需要脚本。声明为数组，每项提供 repo、objective 和 execution。repo 是干净本地仓库的绝对路径，execution 沿用面板声明，服务启动参数中的独立占位符 `{port}` 由验证脚本替换。只允许本地只读场景，使用独立克隆和工作树。验证完成后丢弃测试目录。

复盘由 Host 从当前观察结果、证据、恢复与释放状态生成。只统计本次通过条件。缺失的原件不能以摘要或历史结论代替。外部事项从显式来源绑定识别，目标描述中的编号不参与匹配。

Host 导出 appendAcceptanceRecord(engine, goalId, tools)，仅供持有可信工具能力的调用方显式调用。tools.read 读取当前事项和范围，tools.authorize 核对本次记录追加授权，tools.appendIfCurrent 必须原子校验版本、执行幂等追加并返回回执。缺少任一能力时不得授权。记录只含已核实条件的编号、证据摘要和目标引用，不传凭据、原始响应或自由文本。不会自动改变外部事项状态。隔离验证不连接外部写入工具。

### 隔离验收的登录与恢复

在面板 execution 中声明 session，值须引用 resources.credentials 中的资源。只允许本地候选服务、UAT、自主计划。查询参数随完整路径冻结，禁止在 URL 放置秘密。项目仓库无需新增文件。

可信运维方在预览前将一次性授权放入 Host 状态目录。文件名为 `session-<摘要>.json`，摘要由 `SHA256(JSON.stringify([repo.id,execution.session]))` 按 UTF-8 编码计算，使用小写十六进制。目录仅供 Host 使用，授权、凭据和上传文件均须为当前用户所有、无组和其他用户权限的普通文件。

- 绑定 repo、directory、commit、service、credential、expires（毫秒）、subject。service 包含端口及完整启动参数。
- 指定 file（密码文件路径）、login、logout、userKey、passwordKey、tokenField、reads。reads 逐项限定 path 和 field。可通过 logoutField 和 logoutValue 验证退出回执。
- 需要变更时声明 changes，须与用户授权且模型选中的操作逐项相同。可选 uploads 逐项声明 path、method（POST 或 PUT）、field、name 与 file。对应变更的 value 须为文件 SHA-256。单文件上限 16 MiB。
- 驾驶舱预览展示凭据引用、有效期、上传范围及授权摘要。Host 将摘要与草稿编号绑定进计划，开立时复核并消费一次。没有匹配授权、文件变化或越权时停止。界面不接收凭据和文件系统路径。

文本更新要求当前资源有强 ETag，写入支持 If-Match 和幂等键，回读能核对新版本、操作键和预期值。文件使用 multipart/form-data 发送，读回的资源值须为文件摘要。可恢复资源通过条件 PUT 恢复先前文本值。前向写入受有效期约束，恢复先于注销。丢失认证会话后禁止降级为匿名操作。进程中断导致退出或恢复无法确认时保持阻塞。

插件卸载时停止接收新目标，等待在途验收结束。重启对已完整保存的结果复核证据，未确认的操作不得再次发起。隔离脚本通过 SA_VERIFY_AUTH=1 和 SA_VERIFY_INFLIGHT=1 验证认证上传与执行中重载。

外部追加前先读取来源，授权后再读取一次。两次均须明确 closed 为 false，且工具须提供原子条件追加能力。已有匹配回执时返回重复结果。只提供普通追加接口时停止。


### 其他授权方式

- JSON 资源按声明读取当前值和版本，PATCH 携带预期版本，回读核对写入结果。恢复前遇到版本冲突即停止。
- 已有选择接口可在授权下切换当前会话使用的职责。切换前后均核对，恢复前再次检查。无原子条件更新的接口仍存在并发窗口。
- 创建类上传须声明保留原因和回执校验字段。先记录操作键，收到创建编号后再回读详情。结果不确定时阻塞，禁止自动重放。
- 页面观察通过 ego 在授权的本地前端执行登录、指定页面元素检查和退出。页面结果使用布尔值，退出未确认时阻塞。页面观察不能替代后端权限核验。

观察字段 `@forbidden` 用于声明预期拒绝的 GET 检查。仅支持 HTTP 403 且 JSON 中 code 为 403、data 为空或缺失、无其他业务字段的响应。预期值必须为 true。其他响应协议尚未覆盖。
