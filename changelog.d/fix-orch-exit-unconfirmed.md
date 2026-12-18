---
type: fix
title: 修复退出未确认 Run 仍判定节点成功并推进后继的问题
---

背景：代码审查复现 P0 问题：工单已关闭且报告完整，但 Run 的 `exitConfirmed=false` 时，预算虽标记为 `unknown`，内嵌与旧兼容工作流仍把当前节点判为 `succeeded`，后继节点继续推进，存在把未确认退出当作完成证据并重复推进的风险。

修改点：`lib/live/workflow-store.js` 新增共享 `runExitUnconfirmed`（同时识别顶层/worker 的 `exitConfirmed === false` 与 interrupted/unknown/lost 运行状态）并用于 `settlementOutcomeOfTicket`；`settleAttemptInState` 支持在可信迟到确认（明确 `consumed`）时把 `unknown` 预留安全转为 `consumed`，已计入的用量不重复收费、首次拿到用量时只补计一次，并保留 `reconciledFrom: 'unknown'` 审计。`lib/live/workflow-run.js` 的 `nodeOutcomeOf` 在工单成功/失败判定前拦截退出未确认的运行（保留闸门等待优先级），返回可恢复等待：节点停 `waiting-external`（`run-interrupted`），后继不推进，step 1.1 继续重读直到可信确认到达。`lib/orchestration/legacy-runtime.js` 的 `legacyNodeOutcome` 接收并校验 Run，推进循环重读停在 `waiting-external` 的 `run-interrupted` 节点，退出未确认时节点不发散、后继不推进、不自动重放新尝试，迟到确认后恢复节点成功与预算单次结算。`lib/live/shared-constraints.test.js` 新增两项双模式回归，覆盖正常完成、退出未知阻塞/预算占用/重复幂等、迟到确认恢复后继及重启恢复。

验证：先补反例确认修复前失败（退出未确认时节点被判定 `succeeded`），修复后 `lib/live/shared-constraints.test.js` 11/11 通过；Host 2313/2313、发布工具 12/12、渲染 792 项通过（另跳过 1 项 UAT 归属夹具），完整 gates 通过。均为本地夹具/独立目录自动化，不是真实业务验收。剩余风险：尚无操作者显式核对未确认 worker 退出并把 `unknown` 预留人工结算/释放的入口，目前恢复依赖可信迟到 Run 确认；真实服务重启/未确认退出组合、真实旧执行器进程与真实业务 UAT 未验。
