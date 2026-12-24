---
type: feat
title: 按「只看所需、看得懂、有层次」重构面板驾驶舱、协作页、顶栏与样式体系
---

背景：Impeccable UI/UX 评审指出面板将大量面向 Agent 内部协议的字段、空占位块和重复提示平铺在主视图，导致首屏信息过载、待办计数口径分裂及术语难懂。

修改点：
- 驾驶舱（`client/src/cockpit.js`）：建立三层信息架构——首屏合并重复的「下一步 / 需要你处理」为带「前往处理」直达按钮的单一行动卡；次级动作过多时收纳进更多菜单；统一目标表「待办」列、NeedsBoard 与顶栏待办口径；修复泳道阶段排序、映射负责人中文称呼；将方法合规、工作流台账与活动收进按需自动展开的「工程台账与诊断」折叠区，隐藏空态的 `ManualBlock`、`IntegrationBlock`、`stale-archive`、`sites` 与 `GoalCollabSummary`，并修复合规卡重复输出阻塞项的问题。
- 成员协作页（`client/src/coordination.js`）：重排为「待批计划与当前分工 → 结论与建议 → 人类可读交流 → 默认折叠的协作策略与协议诊断」；6 个自动策略收拢为三档预设 + 细粒度折叠开关；消息回执与快照默认折叠（投递失败自动展开），空失效归档不再占位。
- 顶栏、流水与成员导航（`client/src/shell.js`、`client/src/flow.js`、`client/src/members.js`、`client/src/live-ui.js`）：顶栏隐藏零值噪声、搜索按钮具名、术语表收进更多菜单；修复 `FactDrawer`「打开台账」传参错误死按钮与 Esc 键关闭及加载/错误反馈，消除硬编码中文；对齐成员页旧版迁移入口。
- 全站人话文案与样式修复（`client/src/i18n.js`、`client/src/settings.js`、`client/src/ticket-detail.js`、`client/src/roles.js`、`client/src/terminal.js`、`client/src/style.js`）：重写术语表覆盖当前核心概念、修正过时「执行」页引导与硬编码中文；修复 13 处断链 `--dsw-alias-text-*` Token、解除 `.sa-switch` 的 `.sa-proto` 作用域限制修复设置页开关样式、消除圆角侧边色条、修正 9px 字号与抽屉 `z-index` 冲突；重建 `client/index.js` 与 source map 并同步 `scripts/render-check.mjs`。

验证：全套 `npm run gates` 15/15 通过（292.7 秒；Host 单测 2694/2694、release 单测 12/12、render-check 951/951 通过，1 项既有 UAT 夹具跳过，proto parity 155/155、states/routes/docs/checkJs/method checks 全绿）；`impeccable detect --changed` 对修改的 `client/src/` 源码 0 告警。未启动真实 DSH 浏览器实测（受环境策略限制）。
