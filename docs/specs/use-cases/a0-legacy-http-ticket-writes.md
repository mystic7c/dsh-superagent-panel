# A0-A 旧 HTTP 工单运行、发布、关卡、回答与改派受控写代理

## 背景

独立内核兼容入口的白名单写代理目前只覆盖旧工单创建、accept、dismiss、stop、automation 与 goal 动作；旧界面对工单的运行（`POST engine/ticket/:id/run`）、发布（`/publish`）、修订（`/revision`）、关卡决策（`/gate`）、回答（`/answer`）、恢复（`/resume`）与未确认运行核对（`/acknowledge-run`）仍统一 409 `KERNEL_COMPAT_WRITE_UNSUPPORTED`。本规格要求按同一受控白名单模式把这些旧写路由映射到内核运行副本台账的确定性意图/动作，不做外部执行、不伪造成功。

## UC-LEGACY-HTTP-TICKET-WRITES 旧工单写路由受控代理

| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |
| --- | --- | --- | --- | --- | --- |
| AC-LEGACY-HTTP-TICKET-WRITES-01 | 运行、发布与修订写代理 | 独立内核兼容入口收到旧 `POST engine/ticket/:id/{run,publish,revision}` | 写代理白名单接入这三条路由：校验工单存在与字段白名单（run 的 dryRun/backend/bot/wait；revision 的 text 必填且有长度上限；publish 既有字段；未知字段与未授权覆盖如 route.backend 返回 400）；把请求登记为确定性意图/动作（同一 requestId 或同内容幂等，同键异内容冲突 409），按旧工单状态做前置检查（终态、进行中或未就绪返回结构化 409，未知工单 404），可运行工单推进为排队待执行并由既有 `advance-legacy`/`legacy-settle` 回写；不得启动内嵌 Engine 或自行执行外部动作 | 合法请求返回 200/202 与工单及意图，重复请求幂等且不重复登记，冲突与守卫错误码稳定；运行副本持久化且重启后幂等；插件路由透传与鉴权边界不回退。单测覆盖正常、守卫、幂等、冲突与插件路由 | 契约 |
| AC-LEGACY-HTTP-TICKET-WRITES-02 | 关卡、回答、恢复与未确认运行核对写代理 | 收到 `POST engine/ticket/:id/{gate,answer,resume,acknowledge-run}` | 按旧语义接入受控写代理：gate 仅对 `gate-blocked` 工单接受 release、retry、stop 并写入决定与活动；answer 校验非空文本并记录回答与重跑意图；resume 校验可恢复的中断运行或工单；acknowledge-run 校验 runId 与非空 reason，把未确认退出核对写入审计且不改写历史运行 | 前置状态不符 409、缺字段或非法字段 400、未知工单 404；重复/重放幂等、异内容冲突 409；不得伪造已执行的成功状态；每类动作有回归（运行副本持久化、重启后幂等、插件路由鉴权） | 单测 |
| AC-LEGACY-HTTP-TICKET-WRITES-03 | 回归与文档 | 完成改动后 | 补 changelog.d 碎片；更新进度/证据文档（`docs/ac-orch-progress.md` 相关条目与 A0 说明）；运行完整检查 | 既有旧 HTTP 写路由与共享约束不回退；Host 测试、发布工具测试、渲染检查与完整 gates 通过；不升版本、不改 CHANGELOG | 单测 |
