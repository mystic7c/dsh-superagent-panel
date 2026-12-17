---
type: feat
title: 解决使用问题记录全部条目：通知群绑定、工作流台账、结构化报告、滞留工单与目标页布局
---
背景：使用问题记录指出八项使用与展示问题：目标缺少可执行的通知群绑定入口（01）；手建目标未利用设置里的群→仓库绑定（02）；工作流台账表格行被 flex 布局破坏、摘要为原始截断文本且内部术语较多（03）；工单详情把结构化 JSON 报告直接当正文粘贴并截断（04）；排队语义把历史 `workflow-held` 工单当作真人待处理（05）；完成条件卡片长文本溢出（06）；目标页底部群内通道/成果包区域冗余、人工入口分散（07）；已完成目标的完成卡片与「沿用范围建新目标」位置不佳（08）。

修改点：
- `lib/live/goals.js`、`lib/live/engine.js`、`client/src/i18n.js`：新增 `goal.notify` 动作与 `setNotifyChat`，候选为 `watchChatIds` 中按 `chatRepos` 匹配本目标仓库的群，拒绝未知群与跨仓群并返回中英文可翻译错误；变更写入目标活动；清除后不回退默认群，并在路由变更后执行通知路由迁移。目标投影列出 `notify.options`，完成目标不再提供修改入口。
- `client/src/cockpit.js`、`client/src/style.js`、`client/src/settings.js`：新建目标弹窗增加通知群选择（唯一匹配默认选中、多群显式选择、可不发通知、换仓库联动），沿用 draftKey 避免重复创建；目标页通知区提供更换/清除入口，文案去掉无法执行的指引；底部群内通道改为头部单一「补充意见」弹窗（保留预设、纠偏类型、历史意见与大文本输入），成果包入口移到头部，移除已完成卡片并把「沿用范围建新目标」放到下一步右侧；完成条件卡片改为两行网格布局并折叠超出证据，长文本可换行；工作流台账改用语义化行与中文阶段/角色/状态标签，增加概览与可展开摘要。
- `lib/util.js`、`lib/live/workflow-run.js`、`lib/live/executor.js`、`client/src/util.js`、`client/src/ticket-detail.js`：解析 JSON 报告并按字段渲染人读摘要与字段视图，原始 JSON 完整保留在「查看原始数据」折叠区；交接摘要不再截断 JSON 对象，运行详情与工单改动区统一使用人读渲染。
- `lib/ticket-status.js`、`client/src/live-ui.js`、`lib/live/workflow-run.js`、`lib/live/engine.js`、`scripts/repair-held-tickets.mjs`：`workflow-held` 归入进行中而非等待真人，新增 `superseded` 终态用于替代的冻结候选；候选重做、目标完成、关闭与启动时清理旧滞留工单；提供默认 dry-run 的历史数据修复脚本（不自动执行）。
- 测试与断言：新增 `lib/live/report-format.test.js`，补充 `goals.test.js`、`engine-goals.test.js`、`ticket-status.test.js` 与 `scripts/render-check.mjs` 的通知群选择、结构化报告、目标页布局、完成卡片移除等断言；重建 `client/index.js` 与 source map。

验证：`node --check index.js`；`node scripts/build-client.mjs --check`；`node scripts/check-keys.mjs`；`npm run check:js`；`npm run types`；`node --test lib/live/*.test.js scripts/release.test.mjs`（2168/2168 通过）；`node scripts/check-method.mjs`；`node scripts/render-check.mjs`（755 通过、0 失败、1 跳过）。
