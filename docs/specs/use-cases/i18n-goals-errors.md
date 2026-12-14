# 目标动作程序错误双语化规格

## 背景

G-000015 只给 `goalError(status, message, i18n)` 增加了可选 twin 透传，`lib/live/goals.js` 其余 `goalError` 与直接抛出的中文程序错误
（目标 CRUD、轮次/阶段推进、预算、确认与验证动作校验等）仍没有稳定 code；英文界面经 `ApiError` 只能回退中文原文。本规格延续既有
约定，给 `goals.js` 面向面板/路由响应的程序错误补齐「原文 + 稳定 code」双发与客户端英文词条；不改字符串字段，不翻译外部自由文本。

## UC-I18N-GOALS-ERRORS 目标动作程序错误双语化

| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |
| --- | --- | --- | --- | --- | --- |
| AC-I18N-GOALS-ERRORS-01 | Host 目标错误双发 | `lib/live/goals.js` 中面向 API/面板的程序性中文错误（`goalError` 与直接抛出的程序错误，如目标 CRUD、轮次/阶段、预算、目标动作校验、确认/范围/取消/归档等） | 在每个生成点原有中文 `message`/`error` 逐字保持的同时附上稳定 `goals.*` code 的 twin（`error.i18n = {code, values?}` 或等价既有透传字段），动态数字/名称走 values | 每个程序性中文错误点都有稳定 code，客户端响应可读到 twin；外部自由文本（`error.message`、worker 报告/提问、读盘/远端原文、用户输入）不编码；已有 twin（含 `executor.*`/`engine.*`/`workflow.*` 及 G-000015 新增）不改动、不重复；`index.js` 路由能透传 goals 错误的 twin；不改变错误状态码/判定顺序/既有中文断言 | 单测 |
| AC-I18N-GOALS-ERRORS-02 | 客户端字典与英文渲染 | `client/src/i18n.js` 与 `ApiError`/`codedText` 消费路径 | 为全部新增 `goals.*` code 补中英词条（占位符与 Host values 键一致），并在渲染路径消费 twin | 英文界面下代表性目标错误（如目标不存在、目标动作不允许、范围/预算校验失败、确认过期或状态冲突等至少三类）渲染英文译文并填充占位符；中文界面保持原文；未知 code 回退原文；测试断言 twin 形状与原文并存，同步 `client/index.js` 构建产物 | 单测 |
| AC-I18N-GOALS-ERRORS-03 | 盘点、回归与文档 | 完成上述改动后 | 在 changelog.d 碎片列明覆盖 code 清单与未覆盖自由文本族，运行全量检查 | `node --test lib/store.test.js lib/live/*.test.js` 全绿（含新增/更新断言）、`node scripts/check-keys.mjs`、`node scripts/build-client.mjs --check`、`node --check index.js`、`npm run check:js`、`node scripts/render-check.mjs` 通过；changelog.d 碎片写明背景、修改点、覆盖 code 数量与验证数字；不升版本、不改 CHANGELOG | 单测 |
