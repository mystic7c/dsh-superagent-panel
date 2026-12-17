---
type: fix
title: 驾驶舱列出未关联目标的工单；设置说明目标前缀；旧 Bot 列表与参与目标行不再挤压重叠
---
背景：Octo SuperAgent 群里未以「目标：」开头的消息会作为独立工单（`goal: null`）进入执行队列，但驾驶舱只渲染目标，这些工单只能在执行队列/执行中里看到；设置里没有说明识别目标需要的「目标：」前缀；成员 → 旧 Bot 左侧列表的长描述会把正文挤到头像下方，参与目标明细行里目标 id 与标题互相重叠。

修改点：
- 驾驶舱（`client/src/cockpit.js`）：从 `engine/goals` 的 `queue` 中筛出无归属工单（`goal` 为空或指向不存在的目标），在目标表下方以「未关联目标的工单」分组列出标题、工单号、Bot、仓库、状态与更新时间；点击打开 Ticket 抽屉；没有目标但存在此类工单时不再显示空态，改为列出这些工单；目标工作区（右侧抽屉打开）时隐藏该分组。`ck2.railNote` 补充「消息须以『目标：』开头」。
- 设置 → 来源（`client/src/settings.js`）：新增 `st.goalPrefixHint` 说明必须以「目标：」或「目标:」开头（或只发「目标」）才会识别为目标，其他消息按普通工单接单。
- 成员 → 旧 Bot（`client/src/style.js`、`client/src/settings.js`）：`.sa-bot-row` 固定不换行、正文 `flex: 1 1 0`；参与目标行把目标 id 固定 `flex: none`，标题放进 `.sa-bot-goal-name` 列内省略截断，不再重叠。
- 重建 `client/index.js` 与 source map。

验证：`node --test lib/live/*.test.js` 2176/2176；`node --test scripts/release.test.mjs` 12/12；`node scripts/render-check.mjs` 758/758（1 skipped）；`npm run check:js`、`npm run types`、`node scripts/check-keys.mjs`、`node scripts/check-method.mjs` 通过。
