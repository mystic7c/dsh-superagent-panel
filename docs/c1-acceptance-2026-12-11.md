# C1 首交验收记录（2026-12-11）

本记录随修复代码提交。范围为隔离 DSH 0.2.3-alpha.2 + Codex、单仓库、交付终点 PR 可审阅。验收执行者为用户明确授权的 Codex Agent；独立复核由实际运行的 Codex review 节点完成。未将 Agent 操作声明为真人操作。

## 真实样本

- 目标 G-000002，实施工单 tkt_8bf445bf938d4ea4。
- 原 Run run_b1ec4185980f45ec 已确认停止；同 Codex 接手 Run run_ebe2447191c1422a 的 previousRunId 指向原 Run。
- 闸门重试 Run run_9b8017dee06b49b4 关联接手 Run，保留同一工单，通过后先回到候选挂起等待独立复核。
- 最终候选 cand_4d835131806e0392，commit e8ce7f5f788535418c7d1062e70b07eb9565edd8，树 25545405c6d5ac33b100954895b9243d9316a645。
- 外部交付 [PR #168](https://github.com/mystic7c/dsh-superagent-panel/pull/168)，验收时 head f23a0752d650e970ba5ebb7fe467744da9a649a3；该 head 的 Node 22/24 必需检查通过。此 PR 交付试点文档，修复代码由 [PR #165](https://github.com/mystic7c/dsh-superagent-panel/pull/165) 交付。

## ADE 核对

| 场景 | 实测与结论 |
| --- | --- |
| ADE-01 | 实际契约 r1→r2、规格与工件入口可追溯；使用修订后的五条 AC。 |
| ADE-02 | 首候选 AC04 失败后换候选，旧候选仍指向旧差异；移走原提交对象返回 unavailable，恢复后内容一致。最终逐 AC 5/5，包含用户授权 Agent 确认的文档 AC05。 |
| ADE-03 | 关闭后后台停止与重新定位材料有留证。浏览器 v1 和 API v2 旧会话撤权前 16 次读取成功；收紧目标权限后同 Cookie/Peer 仍认证有效，但旧目标、工单、候选、证据、历史 Run 与汇总入口共 36 次读取被拒。另一个有效但未授权会话也被拒。 |
| ADE-04 | 原 Run 确认退出，同工单、同后端新 Run 和额度变化可查。另用真实故障工单 tkt_531534541bc54f10 / run_a406eaae5567463e 注入宿主崩溃、worker 仍存活，重启后拒绝接手并保留单一 Run；该反例未绑定目标预算，不充当同目标预算故障证明。 |

## 未知用量的保守处理

原停止 Run 缺完成事件与用量，结果目录为空，临时 Codex 会话无可核对的持久用量。保留实际消耗未知，不补零。目标已报告 2319761 / 6000000 tokens，剩余 3680239 全部冻结，可用为 0；四条未报告用量尝试保持未知。真实台账的新预留探针被拒，前后计数不变且未启动 worker。未知占用跨重启保留，增加预算不会解除冻结；无上限目标也先拒绝新尝试。

## 验证与放行

- 当前修复工作树本地 `npm run gates` 14/14，Host 1166/1166，发布工具 12/12，渲染夹具跳过 1 项 UAT，不计为真实业务 UAT。
- 用户明确授权 Agent 执行走查和验收；新进程只读持久材料重建 Run 链、候选、终点与可做的下一步，已形成验收记录。
- C1 首交在本记录声明的组合内通过。冻结目标不再派发；不扩大到 A0、C2/C3、Octo、多 Agent、逐账号权限或真实部署。
- 修复集成 CI 必须核对 PR #165 当前 head；PR #168 的检查不替代修复集成 CI。当前结果见 [PR #165 checks](https://github.com/mystic7c/dsh-superagent-panel/pull/165/checks)。未执行合并、发版或 Desktop 安装。

原始材料位于原工作区 ignored 的 `verification/c1-retest-2026-12-11/`，包括 run-chain.json、endpoint-ledger.json、pr168.json、negative/、goal-access/ 与 token-reconciliation/。原始运行、Cookie、令牌和完整会话不随 Git 分发；新检出可从本记录核对范围，并向原工作区取得原件。代码回归入口为 lib/live 的 API、executor、worker-cli、workflow-run 与 workflow-store 测试。
