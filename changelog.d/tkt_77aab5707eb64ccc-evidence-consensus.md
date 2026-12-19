---
type: feat
title: 假设与反证绑定原件版本，缺少实验证据的共识保守拒绝
---
背景：协同结论包与工作流报告此前依赖自述与任务完成情况，缺少可核对的原件版本绑定与逐项验证，无法区分假设、观察、已证实与反证，容易在无实验支持时自动验收并关闭协同。

修改点：新增 `lib/live/evidence-claims.js`（主张规范化、原件 sha256/字节/时间/目标/责任方/实例绑定、原件失效与缺失派生、验证台账逐项校验、可区分假设的实验建议）；`lib/live/coordination.js` 消息/结论接入结构化主张与证据绑定，`submitConclusion`/`decideConclusion`/`closureFacts` 以独立验证台账与新鲜绑定为准，未就绪时保持未决或建议并返回实验建议，不写 accepted/closed；`lib/live/engine.js` 提供 `goals.evaluateEvidence` 只读台账；`lib/live/workflow-run.js` 校验节点报告结构化主张，`lib/live/collab-handoff.js` 只交接证据校验通过的已接受结论；`client/src/coordination.js` 与 `client/src/i18n.js` 增加主张表单、逐项校验、失效/缺失与实验建议展示（中英文），并重建 `client/index.js`；更新 `docs/pages.md` 与渲染断言。

复核修复：报告与协同提交强制校验假设/反证/已证实的提交实例、目标、验证责任方与显式原件摘要/字节/时间，缺项、空证据或伪造拒绝；验证台账适配与协同转接强制校验 goalId/planId/planRevision/target；已验收结论在读取与交接时按当前原件、计划、目标重新求值；补齐 14 个原因码中英文文案并重建客户端；render-check 的固定等待按 0.35 缩放以在 180 秒预算内完成全部断言。

验证：新增 `lib/live/evidence-claims.test.js` 覆盖绑定、双方来源、篡改与缺失失效、无实验/无台账保守拒绝、有效台账通过、实验建议与报告校验；补充 `lib/live/coordination.test.js` 自动验收/收口阻断用例；`node --check index.js`、`node scripts/build-client.mjs --check`、`node scripts/check-keys.mjs`、`npm run check:js`、`npm run types`、`node --test lib/store.test.js lib/live/*.test.js`、`node scripts/render-check.mjs`、`node scripts/check-method.mjs` 均通过。
