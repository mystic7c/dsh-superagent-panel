---
type: fix
title: 修复统一决定守卫的已提交重放与节点动作崩溃对账
---
背景：独立复核发现：validation.import 已提交请求在契约修订/被测版本前进后重放被误判过期并写入 stale；workflow.node 在领域写入后、决定记录写入前崩溃时，对账误判 absent 并删除 pending，导致同键重试永久 409。

修改点：goals.js 的 validation.import 对已提交请求改为校验并返回首次落盘记录（保留签名校验结果），不重跑当前快照校验，并在重放时补回历史崩溃孤儿的记录索引；workflow.node 节点状态改动与决定记录改为经 workflow-store.js 的 commitRecord 在单次串行写内落盘（新增 applyNodePatch 供事务内复用），对账要求记录已在索引中，并对旧版本已写领域缺记录的 pending 按节点更新证据补写决定记录后返回首次回执。新增两个回归测试覆盖两处场景。

验证：node --test lib/live/*.test.js 2495/2495；unified-request-hardening.test.js 7/7；语法、构建、key、方法包与文档检查见工单报告。
