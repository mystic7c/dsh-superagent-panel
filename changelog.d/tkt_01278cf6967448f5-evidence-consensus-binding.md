---
type: fix
title: 报告主张绑定认证身份与计划版本，已验收结论读取时重查验证台账
---
背景：复核发现节点报告的结构化主张只信任报告自述的提交实例、目标与计划，伪造字段可通过校验；协同视图与已验收结论交接只读取提交时固化的台账快照，台账失效后仍显示可验收并放行父节点；客户端逐行主张输入缺少原件摘要、字节数、记录时间与所属目标，无法提交假设/反证/已证实绑定。

修改点：`lib/live/evidence-claims.js` 的 `normalizeClaims` 支持强制认证提交者并校验计划/修订，`validateReportClaims` 改为要求调用方传入认证 actor、工作流目标、节点计划与修订（比对报告自述的 `goalId`/绑定字段）；`lib/live/workflow-run.js` 从工单/运行/节点认证上下文构造可信绑定并传入节点报告校验；`lib/live/collab-handoff.js` 的 `acceptedConclusionOf` 改为异步，必须用独立台账查询重新求值并拒绝缺少查询或结果未就绪的已验收结论，`collaborationHandoffForNode` 交接前刷新台账；`lib/live/coordination.js` 的 `refreshLedgers` 与 `_visible` 在列表/详情投影时重查台账（同步查询失败或异常按阻断处理），`lib/live/engine.js` 与 `index.js` 的协同视图/详情读取先刷新台账；`client/src/coordination.js` 逐行主张格式补齐 `SHA-256 | 字节数 | 记录时间 | 所属目标` 并默认当前目标，中英文文案与 `scripts/render-check.mjs` 断言同步；更新 `docs/pages.md`。

验证：新增 `lib/live/evidence-claims.test.js` 覆盖伪造报告身份/目标/计划版本拒绝、台账失效后列表投影与已验收结论交接失效；更新 `lib/live/collab-handoff.test.js` 异步交接断言；渲染断言覆盖带摘要/字节数/记录时间/目标的逐行主张提交；`node --check index.js`、`node scripts/build-client.mjs --check`、`node scripts/check-keys.mjs`、`npm run check:js`、`node --test lib/live/*.test.js`、`node scripts/render-check.mjs` 全部通过。
