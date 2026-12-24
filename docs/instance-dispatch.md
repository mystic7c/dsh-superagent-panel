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
| 预检 | 锁定环境、工作区、端口及凭据引用。先读取全部资源，获取非敏感文本快照和强 ETag。 |
| 准备 | 已满足的共享配置不写入，变更一次后可供多项检查使用。 |
| 执行 | 每个路径只可声明一次。同一个 action 可以关联多个路径，每条记录独立核对。执行前已经满足的状态不能作为执行证据。 |
| 验收 | 使用独立 GET 检查，最多一个主检查和七个附加检查。逐项保存状态、摘要、模型判断。 |
| 恢复 | 按变更的逆序恢复，重新读取核实。显式声明 retainReason 时保留已确认的记录，业务失败时该授权仍生效。 |
| 释放 | 核对服务身份后释放本目标的实例和租约。业务通过、恢复确认、资源释放三者缺一不可。 |

### 接口前提与故障处理

仅适用管理员确认具有以下语义的现有接口。读取返回 HTTP 200、强 ETag 和非敏感 UTF-8 文本。PUT 必须原子执行 If-Match 条件更新、识别 Idempotency-Key，并在后续 GET 返回最后一次写入的 Idempotency-Key 与新 ETag。声明最多包含 16 个不同路径。禁止配置包含密码、令牌、身份数据的资源。端点是否落实条件写入需要由服务提供方保证，单凭读取无法证明。

Host 将每个目标的变更记录写入插件状态目录 inspections/目标编号/changes.json。写入前持久化意图，写后丢失回执时回读请求标识和值。无法确认时不重发业务写入。停止、授权撤销及失败时优先恢复。重启只执行对账和必要补偿，中断目标保持阻塞。外部改写、原服务身份不明或无法确认恢复时，核对台账中的 path、key、undo、state 和实际业务记录，不以重新派单代替对账。仅在能核实原服务和资源归属时执行恢复。

使用 node scripts/isolated-verify.mjs --inspection --agent 运行隔离验证。临时服务模拟写入成功后丢失回执。正反例均需确认两个资源恢复、两项检查共享一次配置，且工作树和端口已释放。
