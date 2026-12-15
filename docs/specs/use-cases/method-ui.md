# 合规投影与界面展示（S4）

## 背景

依据 `docs/plans/methodology-implementation.md` §7.7：在目标投影与客户端展示方法合规信息（SPEC 基线、场景覆盖、Red/Green、四维评审、未覆盖项），不合规项进入现有待办机制，旧 Host 缺字段时优雅回退。

## UC-METHOD-UI 合规投影与界面展示

| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |
| --- | --- | --- | --- | --- | --- |
| AC-METHOD-UI-01 | 合规投影与 attention | 目标投影读取方法合规数据，或缺 SPEC/缺评审/未覆盖项 | `goals.js` 的 `project()`/engine 工作流投影增加 `compliance`：specId/version/status/risk/methodProfile、场景覆盖与类型计数、Red 证据、四维评审结论、未覆盖项与 gap；不合规/缺失项进入 `attention`（复用 NeedsBoard 待办机制，新增 kind） | 投影返回稳定 `compliance` 与 `attention` 项且字段完整；缺数据时按旧字段回退不崩；`needsHuman` 既有口径不变；新增 goals/api 测试覆盖 | 契约 |
| AC-METHOD-UI-02 | 客户端合规展示与回退 | 驾驶舱确认卡、目标工作区/工单详情与仓库设置渲染，含中文/英文/旧 Host 无 compliance 数据/390px | `client/src/cockpit.js` 确认卡/目标工作区展示 SPEC 基线、场景列表（类型/证据）、风险、适用检查、未决项，`shadow` 显示告警样式而非阻断；`ticket-detail.js` 展示合规与四维评审摘要；`settings.js` 展示/编辑仓库 method 配置与 probe 合规报告（保存走 diff/快照）；`client/src/i18n.js` 补中英词条；`style.js` 样式；重建 `client/index.js` | 中英文渲染文案与占位符正确；旧 Host 缺 `compliance`/`method` 字段时不崩并回退；390px 无横向溢出；render-check 增加合规卡、shadow 告警、旧 Host 回退、英文断言；`check-keys`、`build-client --check`、`check-states` 通过 | 单测 |
| AC-METHOD-UI-03 | 回归与文档 | 完成上述改动后 | 补 changelog.d 碎片说明背景/修改点/验证数字；运行完整检查 | 既有 render-check/goals/api 测试全部通过；新增测试通过；`node --test lib/live/*.test.js`、`node scripts/render-check.mjs`、`node scripts/check-keys.mjs`、`node scripts/gates.mjs` 通过；不升版本、不改 CHANGELOG | 单测 |
