---
type: breaking
title: 后端启停统一到 Worker 池
---

背景：旧单值 `workerBackend`、`workerModel` 和 `workerCommand` 与当前 `executor.workers` 同时存在时，派发和可用性探测可能读取不同后端配置。

修改点：删除旧设置写入口和执行回退；后端启停、模型与 CLI 路径均从 `executor.workers` 读取。旧字段单独出现时明确关闭 Worker 池，避免静默转用 DSH；显式声明当前 Worker 池后才恢复派发。

验证：配置、路由、可用性、CLI 与执行器定向测试 375/375；完整门禁 `npm run gates`。
