# A0-A 旧 HTTP 工作流签收与验证导入受控写代理

## 背景

兼容入口的 `goal/:id/action` 白名单已覆盖 confirm、decide、retry、resolve-finding 等动作，但旧 HTTP 仍缺 `workflow.accept`（签收）与 `workflow.validation.import`（验证记录导入），这些旧调用当前返回 409 `KERNEL_COMPAT_WRITE_UNSUPPORTED`。本规格要求按同一受控写代理模式补齐工作流签收与验证导入，并保持不可变决定/原件语义、请求幂等与越权拒绝。

## UC-LEGACY-HTTP-WORKFLOW-WRITES 旧工作流签收与验证导入

| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |
| --- | --- | --- | --- | --- | --- |
| AC-LEGACY-HTTP-WORKFLOW-WRITES-01 | 工作流签收 | 旧客户端对运行副本中的工作流目标提交 `POST engine/goal/:id/action` 的 `workflow.accept` | 白名单新增 `workflow.accept`（字段 expectedRevision、expectedTarget、expectedAcceptanceDigest、requestId、note；操作者由服务端注入，忽略请求体 actor）；按内嵌同语义校验必填 note、契约修订/目标/验收摘要快照与幂等/冲突，写不可变签收决定记录并更新台账签收节点 | 缺字段或快照过期 409/400，同一 requestId 幂等、同键异内容冲突；非工作流目标或状态不符拒绝；核对签收原件缺失/被改写时不伪造签名；运行副本持久化与重启幂等；插件路由鉴权边界不回退。单测覆盖正常、幂等、冲突与过期 | 契约 |
| AC-LEGACY-HTTP-WORKFLOW-WRITES-02 | 验证记录导入 | 旧客户端提交 `workflow.validation.import` 导入人工或外部验证记录 | 白名单新增 `workflow.validation.import`，按既有导入结构校验（记录 ID/类型、非空时间字段、AC 与契约/目标/摘要绑定、原件结构）；以原子方式写入运行副本验证原件文件与索引并维护 `recordRefs` | 合法导入返回创建/沿用计数与原件引用；同一请求重放幂等不重复建原件，同键异内容冲突；过期（候选/规格已变）或缺少/损坏原件拒绝；不覆盖已有历史原件；插件路由鉴权与授权目标解析不回退。单测覆盖导入、重放、冲突、过期与损坏 | 单测 |
| AC-LEGACY-HTTP-WORKFLOW-WRITES-03 | 回归与文档 | 完成改动后 | 补 changelog.d 碎片；更新进度/证据文档（`docs/ac-orch-progress.md` 相关条目与 A0 说明）；运行完整检查 | 既有旧 HTTP 写路由、旧兼容运行时与共享约束不回退；Host 测试、发布工具测试、渲染检查与完整 gates 通过；不升版本、不改 CHANGELOG | 单测 |
