---
type: fix
title: 部署记录保存 Job 身份与完成时间，不将截断结果视为成功
---
背景：部署记录只保存 Job 名称，无法区分同流水线的部署重试；每次轮询还会推进 at，终检可能把轮询时间当作新的部署边界。截断的 Job 列表也可能凭可见的一条成功记录宣告部署。

修改点：GitLab Job 映射保留 startedAt/finishedAt；部署记录保存 Job id 和平台完成时间 completedAt。同 Job、状态、版本和环境的后续轮询保留首次观察 at，并另记 checkedAt；新 Job 产生新观察。Job 列表截断保持 deploy-pending/jobs-incomplete，不探测 UAT、不宣告部署完成。没有平台完成时间时不捏造 completedAt。

验证：GitLab 与 executor 定向全量测试 221/221 通过；覆盖轮询、同流水线 Job 重试、平台时间映射及截断列表拒绝。集成 gates 14/14、Host 1183/1183、发布工具 12/12，渲染夹具 1 项 UAT 跳过；不代表真实 GitLab 部署或 C3 UAT 已验证。
