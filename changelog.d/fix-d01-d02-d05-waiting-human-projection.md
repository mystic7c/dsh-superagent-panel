---
type: fix
title: 工作流等待节点投影可读原因、待确认 AC 入口并清理过期错误
---
背景：D-01/D-02/D-05 中，等待人工的工作流节点在 nextAction/attention 仍只给通用文案，validate-acs 等待时看不到待收口 AC 列表与确认入口，上一轮的 lastError 还会挂在新一轮已进入待命/运行的节点上。

修改点：Host 在工作流节点投影中按 lastError.reasonI18n 统一生成可读标题、原因、详情与可用动作（轮次上限→调高授权轮次/叫停/收口，AC 未收口→去验证台账确认 AC/叫停/收口，报告无效→重试/叫停/收口，未知 code 回退通用文案），nextAction、needsHumanReason 与 attention 共用同一来源；验证类节点 waiting-human/waiting-external 时投影 pendingAcs（含复核通过后的 suggestedObserved/evidenceRefs 预填）、acCounts 与 ledgerOutcome；非阻塞节点不再投影历史 lastError，reworkPatch 重置待命节点时清除 summary/summaryI18n。客户端 attention 展示节点级原因/详情，节点行按阻塞原因给出主操作（调高轮次上限/去验证台账确认 AC），逐 AC 台账为待收口 AC 提供「确认通过」（对应 ac.confirm）入口。新增中英文案与渲染断言。

验证：`npm run gates` 15/15 通过（283.1 秒），Host 全量回归 2635/2635；新增 D-01/D-02/D-05 回归（goals-attention 3 项、goals 1 项、workflow-run 1 项）与 render-check 待收口 AC 确认入口断言；未做真实浏览器/Desktop 点击验收。
