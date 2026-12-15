---
type: feat
title: 设置保存前生效预览（UI-05）
---
背景：产品设计 §4.7 要求设置保存前预览影响的既有对象与生效范围；此前只有高风险开关确认清单与仓库编辑 diff，普通改动直接写入，操作者看不到保存会影响哪些在跑工单、排队任务与目标。

修改点：
- `client/src/settings.js`：新增可导出的纯函数 `settingsImpactOf(group, draft, { data, goals })`，根据 draft 映射后的 patch 与当前 `engine/status` / `engine/goals` 读模型生成影响行：引擎开关、暂停派发/接单、执行器/自动执行/推送/合并、轮询间隔、监听群/发送者规则、Worker 后端路由、评估模型与通知设置，并列出当前在跑/排队/等待人工工单数与进行中/排队目标数；无变化返回空。页内通过 `useLiveResource('engine/goals')` 读取目标统计（旧 Host 缺失时退化为工单负载与通用说明）。
- 设置保存区：dirty 状态显示「生效预览」面板（标题、说明、影响列表）；高风险确认块在变更清单后同时展示影响列表；文案进入中英字典（新增 22 个页面词条）。
- `client/src/style.js`：新增 `.sa-impact` / `.sa-impact-list` 样式，沿用 0.5px 描边、4/8 间距与 tokens；重建 `client/index.js` 与 source map。
- `scripts/render-check.mjs`：新增 `settingsImpactOf` 纯函数用例（执行开关/暂停、Worker、通知、空 draft）及 dirty 设置页/高风险确认中的生效预览 DOM 断言。

边界：当前配置模型只有来源、通知、评估、运行、Worker、写权限与仓库；没有预算上限/试点/岗位实例字段，因此未生成这些维度的预览。既有目标契约与历史记录不被预览宣称改写。

验证：
- `node scripts/render-check.mjs`：663 项通过、1 项既有跳过、0 失败。
- `node scripts/check-keys.mjs` 通过（1530 literal / 1142 shared / 2201 page-local / 580 Host reason codes）。
- `node scripts/gates.mjs`：14/14 通过（236.2 秒）；隔离浏览器实测切换自动执行后显示生效预览（当前负载、现有目标与影响说明）。
