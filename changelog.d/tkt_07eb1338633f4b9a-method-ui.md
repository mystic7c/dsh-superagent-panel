---
type: feat
title: 方法合规投影与界面展示（UC-METHOD-UI / S4）
---
背景：方法论文档 §7.7（S4）要求把 SPEC 基线、场景覆盖、Red 证据、四维评审与未覆盖项投影到目标/工单，并在驾驶舱、工单详情与设置页展示；不合规或缺失项进入待办机制，旧 Host 缺字段时优雅回退。

修改点：
- `lib/live/compliance.js`：新增共享纯函数 `buildCompliance` / `complianceAttentionOf`，聚合 SPEC 基线、场景覆盖与类型计数、Red 证据、四维评审、未覆盖项/gaps；不合规/缺失项生成 `kind: 'compliance'` 的 attention 项（shadow 仅告警不阻断），不改变 `needsHuman` 既有口径与 `NEEDS_HUMAN_KINDS`。
- `lib/live/goals.js`、`lib/live/engine.js`：`goals.project()`、`workflowView`/`refreshWorkflow()` 与 `ticketView()` 增加可选 `compliance`，仅在启用 method 或存在 spec-v1 数据时返回对象，旧 ac-table/未配置 method 的目标返回 `null`/不返回该字段；`attentionOfGoal` 追加合规待办且不改 needsHuman 判定。
- `lib/live/workflow-run.js`：`review-code` 失败结论（verdict=fail）同样把结构化四维评审（verdict/dimensions/blocking/evidenceRefs）持久化到节点 `outputs.review`，合规投影不再把失败评审显示为未评审或丢失 blocking。
- `lib/live/live-json.js`、`client/src/settings.js`：仓库 method 保存改为递归合并补丁，显式 `null` 删除顶层或嵌套键（`paths`/`checks`/`risk` 等），编辑器发送删除补丁，diff 预览展示编辑后的完整 method，不再被浅合并恢复旧键。
- `lib/live/compliance.js`：H/E/INV 全部行为场景缺 Red 证据都记为 gap 并进入 attention。
- `client/src/cockpit.js`、`ticket-detail.js`、`settings.js`、`i18n.js`、`style.js`：确认卡展示场景证据、适用检查、shadow 告警（warn-box 非阻断）；目标工作区合规卡展示基线/场景列表（类型、证据、覆盖、Red）/风险/检查/四维评审/阻塞项/证据引用/完整未决项；工单详情展示合规与四维评审摘要；设置页展示并编辑仓库 method 配置与 probe 合规报告（diff/快照）；中英词条齐全；390px 换行规则。
- `lib/live/compliance.test.js`、`method-config.test.js`、`goals.test.js`、`engine-goals.test.js`、`api.test.js`、`workflow-run.test.js`、`scripts/render-check.mjs`：补投影字段、attention、needsHuman 不变、H/E/INV 缺 Red 告警、method 删除嵌套键持久化、旧目标 null/旧 Host 回退、失败评审持久化、ticketView/project/HTTP 路由与渲染断言（含工单详情合规区中英文、旧 Host 回退、shadow、390px）。
- 重建 `client/index.js` 与 `.map`（不改 `package.json` 版本与 `CHANGELOG.md`）。

验证：`node --test lib/live/*.test.js`（全量通过）；`node scripts/render-check.mjs`（通过）；`node --check index.js`、`node scripts/build-client.mjs --check`、`node scripts/check-keys.mjs`、`npm run check:js`、`node scripts/check-states.mjs`。
