---
type: fix
title: 修复首次启用插件请求超时与超时文案占位符
---
背景：安装最新版后首次启用插件，页面先报「请求超时（{seconds} 秒无响应）」并显示宿主断开、目标数据停在最后一次读取。原因有两层：Host 半 `ready` 先由 `createEngine()` 完整加载一次，`start()` 又无条件再加载一次；而每次加载/投影都在每个目标上调用 `OperationsStore.all()` 克隆整份约 16MB 的运行台账，叠加启动时对历史 stopped 目标逐目标重写 `live-state.json` 与重复 claim 已停止的工作流台账，首启耗时约 26 秒，超过客户端 20 秒读超时。同时 `PanelProvider` 的 `caller` 包装只转发 key、丢弃插值参数，导致超时文案原样显示 `{seconds}`。

修改点：`lib/live/operations.js` 新增只读 `readAll()`，`lib/live/goals.js` 的 `workflowRoundContext` 与 `lib/live/engine.js` 的 `goalContext` 改用不克隆的台账视图；`Engine` 记录加载态，`start()` 仅在未加载或已 `stop()` 时重新加载；`stopOpenTickets` 对没有待收口工单的 stopped 目标跳过整份 `live-state.json` 写入；`syncGoalWorkflowStopped` 复用预加载的只读台账，对已 `stopped`/`completed` 的台账不再 claim 或重写所有权；`client/src/api.js` 的 `PanelProvider` caller 转发 `(key, values)`，并重新构建 `client/index.js` 与 sourcemap。

验证：全仓 `npm run gates` 15/15 通过（282.8 秒；Host 2648/2648、release 12/12、render 940/940，1 个 UAT 环境用例跳过）；`lib/live/operations.test.js` 15/15，`lib/live/engine-goals.test.js` 新增启动无写入/不重写已停止台账/不按目标克隆运行台账、以及 `start()` 不重复加载的回归用例通过；`scripts/render-check.mjs` 新增 provider 超时文案插值检查通过。真实桌面状态只读副本（89 目标、523 工单、18.8MB operations.json）冷启动加载由 13.1 秒降至 1.9 秒，`start()` 由再次加载约 13 秒降至 36 毫秒，缓存目标视图 16 毫秒、权威视图 203 毫秒。
