---
type: feat
title: 独立内核控制入口支持受信配置、持久预算与摘要产物
---
背景：A0-A 独立控制入口此前只执行无配置的固定任务，缺少可信策略、运行预算和可核对产物，旧 schema 也没有承载这些状态的表。

修改点：SQLite schema 升到 3，新增 `kernel_policy` 与 `kernel_runs` 表，schema 1/2 仍须显式升级，并支持 v2 升级保留原回执；状态目录允许私有 `artifacts/` 目录。`KernelControl` 新增 `configure`（允许任务、`maxRuns`/`maxTokens`、固定 Codex 版本；规范化摘要保存，同内容幂等、不同内容拒绝）、`status` 预算摘要、`artifact` 摘要读取；claim 与回执同事务检查允许任务和预算并写预留行，完成回执结算用量与产物引用；模型预留、未知退出或未上报用量在有限 token 额度下冻结余额；新控制者接管时把旧 ownerEpoch 的遗留预留转 `unknown`；模型探测在版本不匹配时于调用模型前失败。每次完成运行把规范化结果原子写入 `artifacts/<sha256>.json`（目录 0700、文件 0600）并在回执登记，`artifact` 重新校验路径、权限、字节数、摘要与规范 JSON。`scripts/kernel-control.mjs` 增加 `configure`/`artifact` 并让 `status` 返回策略与预算。

验证：Host 2223/2223、发布工具 12/12、渲染 780 项通过（另跳过 1 项 UAT 归属夹具）；新增配置限定/幂等/冲突、`maxRuns` 与 token 预算、未上报用量冻结、版本不匹配前置拒绝、产物读取与篡改反例、遗留预留接管、schema v2→v3 升级、artifacts 目录权限测试；`node --check index.js`、`build-client --check`、`check-keys`、`types`、`check:js` 与完整 gates 通过。未实现旧 Engine JSON 单写者迁移/回滚、真实业务后端或业务产物，也未重新调用真实模型。
