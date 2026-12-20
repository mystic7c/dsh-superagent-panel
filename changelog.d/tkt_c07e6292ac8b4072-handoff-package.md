---
type: feat
title: 持久交接包：可核验快照、继任恢复、缺口标注与旧身份写隔离
---
背景：实例替换/继任、协调者替换与同工单新 Run 接手需要可核验的持久交接，避免上下文、未决项与预算占用在交接中丢失或重复计费。

修改点：新增 lib/live/handoff-package.js（schema v1 校验、canonical SHA-256 摘要、append-only 幂等存储、字段级新鲜度与 gap 推导）；RoleStore replace 生成/绑定 handoffPackageRef、按幂等请求键重放、撤销旧实例写权并拒绝旧身份/过期代号写入；Engine 增加 handoffAuthorities、generateHandoffPackage、loadHandoffPackage（仅凭包+权威快照恢复并标缺口、重复加载幂等、不重复占用预算），协调者替换转发幂等键与 expected 并保留包引用；index.js 增加只读交接包查询与加载路由；客户端实例交接卡、协调者交接与任务交接卡展示包版本/摘要与旧版空态，补充中英文 reason 文案。

验证：node --test lib/live/handoff-package.test.js 6/6；key 检查、types、check:js 与 Host 全量测试闸门通过。
