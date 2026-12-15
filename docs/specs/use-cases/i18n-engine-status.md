# 引擎状态、自检与投影说明双语化规格

## 背景

动作错误与路由错误已双语化（`errorI18n` / `reasonI18n`），但 `lib/live/engine.js` 的状态/自检/投影说明字段仍是纯中文程序文本：
工单状态详情（`ticket` 的 detail/lastStatus 等）、配置检查详情、自检摘要、readiness 原因、列表过滤原因等。客户端投影有时还会丢弃
这些说明字段的 twin（如 `sourceStatuses` 丢 `detailI18n`、`backendStateOf` 丢 `reasonI18n`）。英文界面下这些说明仍显示中文。
本规格为这一类「非动作错误」的说明字段补齐稳定 code twin、投影透传与客户端英文词条；纯外部自由文本与活动流正文不在范围。

## UC-I18N-ENGINE-STATUS 状态与自检投影说明双语化

| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |
| --- | --- | --- | --- | --- | --- |
| AC-I18N-ENGINE-STATUS-01 | Host 状态/自检/投影说明双发与透传 | `lib/live/engine.js` 中程序生成的状态详情、自检检查/摘要、readiness 原因、列表过滤原因、`lastStatus` 等说明字段 | 在原有中文字段逐字保持的前提下，为每个说明点附稳定 `status.*` code 的 twin（`<field>I18n = { code, values? }`，沿用既有 `textI18n` 等约定）；动态名称/数字/计数走 values；客户端投影路径（如 engine 的 `sourceStatuses`/`backendStateOf`/selfcheck 投影与相关 module/records 投影）不得丢弃 twin | 所有程序生成说明字段都有稳定 code 且 twin 出现在投影结果中；纯外部自由文本（`messageOf(error)`、远端/git/磁盘/CLI 输出、用户输入、worker 报告正文、活动流 `addActivity.detail`）不编码；已有 twin 不改动、不重复；既有中文字段、状态码与判定顺序不变；不得为不可达分支编造测试 | 单测 |
| AC-I18N-ENGINE-STATUS-02 | 客户端字典与英文渲染 | `client/src/i18n.js` 与客户端消费状态/投影字段的渲染路径 | 为全部新增 `status.*` code 补中英词条（占位符与 values 键一致），在客户端展示状态详情、自检、readiness、过滤原因的位置消费 twin | 英文界面下至少三类状态/自检/投影说明（如工单状态详情、自检/readiness 原因、列表过滤原因）渲染英文译文并填充占位符；中文界面保持原文；未知 code 回退原文；测试断言 twin 形状与原文并存并在投影后仍在，同步 `client/index.js` 构建产物 | 单测 |
| AC-I18N-ENGINE-STATUS-03 | 盘点、回归与文档 | 完成上述改动后 | 在 changelog.d 碎片列明覆盖 code 清单与剩余未覆盖家族，运行全量检查 | `node --test lib/store.test.js lib/live/*.test.js` 全绿（含新增/更新断言）、`node scripts/check-keys.mjs`、`node scripts/build-client.mjs --check`、`node --check index.js`、`npm run types`、`npm run check:js`、`node scripts/render-check.mjs` 通过；changelog.d 碎片写明背景、修改点、覆盖 code 数量与验证数字；不升版本、不改 CHANGELOG | 单测 |
