# 路由内联程序错误双语化规格

## 背景

`lib/live/goals.js`、`lib/live/executor.js`、`lib/live/engine.js`、`lib/live/workflow-run.js` 的核心原因已双语化，但 Host 路由分发
（`index.js`）里直接构造的 `ActionError` 与内联响应错误（执行器未启用/未允许推送、请求体/参数校验、未知待办/通知/信号/运行、
群/成员/用户读取包装、仓库/配置保存校验、恢复配置校验等）仍是只有中文原文；英文界面经 `ApiError` 只能回退中文。本规格延续既有
「原文逐字保持 + 稳定 code twin + 客户端词条」约定，覆盖路由层内联程序错误；包装保留的外部 `error.message`/远端原文不翻译。

## UC-I18N-ROUTE-ERRORS 路由内联程序错误双语化

| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |
| --- | --- | --- | --- | --- | --- |
| AC-I18N-ROUTE-ERRORS-01 | Host 路由错误双发与透传 | `index.js` 中面向面板的路由内联程序性中文错误（`ActionError`、`throw new Error` 与 `send(res, status, { error })` 的程序原因） | 在每个生成点原中文 `message`/`error` 逐字保持的同时附稳定 `routes.*` code 的 twin（`error.i18n = {code, values?}` 或既有等价字段），响应以既有字段（`errorI18n` 或 `ApiError` 读取的约定字段）透传到客户端；动态名称/数字/状态走 values | 路由层所有程序性中文错误点带稳定 code 且客户端响应可读到 twin；纯外部自由文本（包装的 `error.message`、Octo/远端返回、用户输入、日志）不编码；已有 twin（executor/engine/goals/workflow）不改动、不重复；原有状态码与中文断言不变 | 单测 |
| AC-I18N-ROUTE-ERRORS-02 | 客户端字典与英文渲染 | `client/src/i18n.js` 与 `ApiError`/`codedText` 消费路径 | 为全部新增 `routes.*` code 补中英词条（占位符与 values 键一致）并在客户端错误渲染处消费 twin | 英文界面下代表性路由错误（至少三类，如执行器未启用、请求体不是 JSON、未知待办/通知/运行）渲染英文译文并填充占位符；中文界面保持原文；未知 code 回退原文；测试断言 twin 形状与原文并存，同步 `client/index.js` 构建产物 | 单测 |
| AC-I18N-ROUTE-ERRORS-03 | 盘点、回归与文档 | 完成上述改动后 | 在 changelog.d 碎片列明覆盖 code 清单与未覆盖自由文本族，运行全量检查 | `node --test lib/store.test.js lib/live/*.test.js` 全绿（含新增/更新断言）、`node scripts/check-keys.mjs`、`node scripts/build-client.mjs --check`、`node --check index.js`、`npm run types`、`npm run check:js`、`node scripts/render-check.mjs` 通过；changelog.d 碎片写明背景、修改点、覆盖 code 数量与验证数字；不升版本、不改 CHANGELOG | 单测 |
