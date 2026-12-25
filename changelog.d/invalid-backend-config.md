---
type: fix
title: 显式无效后端配置拒绝运行
---

背景：旧 `live.json` 明确写了无效 `workerBackend` 或 `routing.defaultBackend` 时，归一化会丢弃该值，执行器可能改用 DSH 或第一个已启用后端。

修改点：无有效 Worker 池的无效旧后端保持零可用池；显式无效默认后端保留为不可执行选择。零配置仍使用内建 DSH 默认值，有效的新 Worker 池优先。

验证：配置与路由专项 43 项、配置预览与补丁专项 34 项、`check:js` 通过；新增显式无效配置不执行的负向断言。旧 `workerBackend` 字段本身仍待移除。
