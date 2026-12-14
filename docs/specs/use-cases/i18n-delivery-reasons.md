# 交付与投递程序原因双语化规格

## 背景

UI 实现记录未完成第 6 条指出：`workflow-run.js` 的节点原因/摘要已按「原文 + 稳定 code」双发（`<field>I18n = {code, values}`），
但 `lib/live/executor.js` 的交付持有/闸门程序文案与 `lib/live/engine.js` 的投递/执行错误仍是纯中文；英文界面按
`codedText` 只能回退显示中文。本规格补齐这两个文件里面向面板投影的程序原因，延续既有约定：先 Host 原文字段旁附带
`<field>I18n`，再由客户端字典翻译；不换掉字符串字段，不按中文字符串猜，不翻译 worker 报告等自由文本。

## UC-I18N-DELIVERY-REASONS 交付与投递程序原因双语化

| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |
| --- | --- | --- | --- | --- | --- |
| AC-I18N-DELIVERY-REASONS-01 | Host 程序原因双发 | `lib/live/executor.js` 与 `lib/live/engine.js` 中面向面板/投影的程序生成原因（交付持有、闸门、合并/推送失败、投递错误等中文文案，不含 worker 报告/自由错误原文） | 在各生成点输出原中文字段的同时附带对应的 `<field>I18n = {code, values?}`（稳定 `executor.*` / `engine.*` 命名空间，动态数字/名称走 values） | 原文逐字保持不变且所有既有中文断言/日志继续成立；每个程序原因点都有稳定 code 与可选 values，客户端可见投影（如工单 links/run/error、目标/投递状态）能读到 twin；纯外部错误原文（Error.message、报告正文、读盘原文）不硬编码 code；已有 twin（如 `executor.workflow-held`）不复改/不重复 | 单测 |
| AC-I18N-DELIVERY-REASONS-02 | 客户端字典与英文渲染 | `client/src/i18n.js` 与既有 `codedText` 消费点 | 为所有新增 code 补中英词条（占位符与 Host values 键名一致），并确认渲染路径使用 `codedText`/等价 twin 消费 | 英文界面下代表性交付持有/闸门/投递错误显示英文译文并正确填充占位符；未知 code 回退 Host 原文；中文界面保持原中文；新增断言覆盖至少交付持有、闸门未通过、投递/推送失败三类；构建产物 `client/index.js` 同步 | 单测 |
| AC-I18N-DELIVERY-REASONS-03 | 盘点、回归与文档 | 完成上述改动后 | 列明覆盖的 code 清单与仍未覆盖的自由文本族，运行 Host 全量测试与构建检查，补 changelog.d 碎片 | `node --test lib/store.test.js lib/live/*.test.js` 全绿（含 twin 形状与原文并存断言）、`node scripts/check-keys.mjs`、`node scripts/build-client.mjs --check`、`node --check index.js`、`npm run check:js`、`node scripts/render-check.mjs` 通过；changelog.d 碎片写明背景、修改点、覆盖 code 数量与验证数字；不升版本、不改 CHANGELOG | 单测 |
