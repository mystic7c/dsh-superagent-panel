---
type: feat
title: 旧工作流 full-verify/final-check 内建执行与更多旧 HTTP 受控写路由
---

背景：A0-A 兼容层的旧工作流在未注入钩子时把 `full-verify`/`final-check` 停在等待，旧 HTTP 写代理也只覆盖工单创建/验收/忽略/停止与少量目标动作；需要让部署后全范围验证与终检按旧规则真实执行并写入台账证据，并继续把旧面板的本地写操作安全映射到内核兼容操作。

修改点：`lib/orchestration/legacy-program.js` 为 `full-verify`/`final-check` 增加内建执行（仍保留注入钩子覆盖）：`full-verify` 核对实施工单部署身份/批次与定向复验 `deploymentKey`，按仓库 `workflow.fullVerify` 核对程序 AC 覆盖并用 `runCommand`（或 `deps.runCommand`）在仓库内执行命令、传入 `SUPERAGENT_AC_TARGET/ENVIRONMENT/DEPLOYMENT_KEY`，解析 `acResults`、写入 `artifacts/full-*.log` 工件并逐 AC 校验后追加 `verification` 记录；`final-check` 核对 full-verify 部署批次、解析定向复验报告（缺 target/environment/checked 或错版本时重开 `re-verify` 记 `report-invalid`）、合并 findings 并校验人工处理决定原件、核对部署与定向复验之后同版本/同部署批次的新验证证据或例外，最后在当前 target 把 fixed findings 标 `verified` 并完成台账。新增 `lib/orchestration/legacy-records.js` 负责运行副本台账记录的幂等追加、冲突拒绝与 `recordRefs` 维护；运行副本派发 `re-verify` 时写入 `workflow.deploymentKey`，`legacyNodeOutcome` 输出 `deploymentKey`。`legacy-runtime.js`/`legacy-http.js` 扩展受控旧写：新增 `POST engine/ticket/:id/automation` 与 `goal/:id/action` 的 `goal.range`、`goal.notify`、`ac.request-evidence`、`workflow.confirm`、`workflow.decide`、`workflow.retry`、`workflow.resolve-finding`；工作流目标的 `ac.confirm` 改为追加人工 `verification` 记录并返回回执；修订递增、幂等/冲突、活动与等待节点放回按旧规则实现，其余旧写继续 409 `KERNEL_COMPAT_WRITE_UNSUPPORTED`。

验证：新增 `lib/live/legacy-program.test.js` 2 项（真实 `runCommand` 执行 `workflow.fullVerify`、工件与记录落盘及 converge@2 终检收口；无配置等待、命令失败退出码、定向复验报告缺 target 重置复验节点与缺部署批次重置复验/全检节点）和 `lib/live/legacy-http-write.test.js` 2 项（`goal.range`/`goal.notify`/工单自动化的边界、幂等与持久化；`workflow.confirm`/工作流 `ac.confirm`/`ac.request-evidence`/`workflow.decide`/`workflow.retry`/`workflow.resolve-finding` 与修订递增、幂等、冲突、状态守卫），并扩展插件路由测试；更新 `legacy-compat.test.js`/`legacy-http-write.test.js` 不支持断言。Host 2301/2301、发布工具 12/12、渲染 792 项通过（另跳过 1 项 UAT 归属夹具），完整 gates 通过。仍未完成：旧 HTTP 其余写路由（工单运行/发布/关卡/回答/改派、目标自主推进/规格自举/修正、工作流签收/验证导入/用量豁免/程序槽位核对、实例/协同/设置等）、旧 `roles.json` 岗位/实例并入、带在飞任务交接、真实旧执行器进程、真实业务后端/产物与服务重启。
