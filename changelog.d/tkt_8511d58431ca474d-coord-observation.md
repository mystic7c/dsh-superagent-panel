---
type: feat
title: 协同普通只读修订的观察轮次与只提示
---
背景：协同允许普通只读修订反复进入待采纳，需要按目标观察轮次并在达到可配置阈值时只提示一次，同时明确提示不构成授权、不自动采纳。

修改点：Host 在 `coordination.json` 新增可选 `observations`（schema 1 兼容），按目标与 ordinary 类别幂等计数、阈值只生成一次 prompt/`plan.observation` 事件并持久化；采纳/拒绝/替代关闭提示且不改计数与策略；新增 `observation.read`/`observation.ignore` 动作与惰性超时，均只更新提示状态。`workflow.coordination.observationThreshold` 默认 3（repos 归一化 + live-json 校验）。Host 在协同视图与目标摘要暴露只读 `observation`（含确定性差异与影响摘要）。客户端新增待采纳计划观察卡（轮次/阈值、差异/影响、仅提示徽标、已读/忽略按钮与中英文词条）、目标页观察标记及事件词条；旧数据/旧 Host 缺字段回退隐藏。补 docs/pages.md 说明与 client 构建产物。

验证：Host 测试 2397/2397 通过（含新增观察 5 项与配置归一化断言）；render-check 801/801 通过；build-client --check、check-keys、types、check:js、release 测试与 check-method 均通过。
