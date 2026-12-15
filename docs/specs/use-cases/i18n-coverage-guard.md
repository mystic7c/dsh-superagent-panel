# i18n 词条覆盖守护规格

## 背景

G-000015/16/17/18 分别新增了 `executor.*/engine.*`、`goals.*`、`routes.*` 与 `status.*` 程序说明 twin，但 `scripts/check-keys.mjs`
的 Host reason code 盘点仍只统计 430 个 `reason.*` 词条，未把 `status.*`（以及新增的其它 `<field>I18n` 前缀）纳入覆盖校验；词条
缺失、中英占位符不一致或 Host twin 与客户端词条脱节只能靠 review 发现。本规格把词条覆盖守卫扩展到全部程序 code，防止回归。

## UC-I18N-COVERAGE-GUARD 程序 code 词条覆盖守护

| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |
| --- | --- | --- | --- | --- | --- |
| AC-I18N-COVERAGE-GUARD-01 | 全量 Host code 盘点 | `scripts/check-keys.mjs` 当前只统计 `reason.*` 词条 | 扩展盘点从 Host 源码（`lib/live/*.js`、`index.js` 等 host 文件）收集全部程序 twin 的稳定 code（至少 `reason.*`、`status.*`、`routes.*`、`goals.*`、`engine.*`、`executor.*`、`workflow.*` 等既有与新增前缀），核对 `client/src/i18n.js` 中 zh/en 词条齐全且占位符集合一致（与 Host twin values 键在可静态判定的场景一致），对缺失/重复/占位符不一致输出清晰错误并以非零退出 | 盘点覆盖所有程序 code（不得只数 `reason.*`）；缺少任一新增 code 的中/英词条或占位符不一致时 `node scripts/check-keys.mjs` 失败并指出 code；现有合法词条全部通过；不误把外部自由文本当 code；测试至少用临时 fixture 或导出纯函数验证缺失词条与占位符不一致两类失败 | 单测 |
| AC-I18N-COVERAGE-GUARD-02 | 既有检查不回退且文档同步 | 扩展脚本后 | 保持既有 key 覆盖能力（字面 key 使用、共享 key、page-local key 校验不弱化）；同步更新文档/脚本注释，并在 changelog.d 碎片说明新增覆盖范围与验证数字 | 既有检查项仍通过且数量不减少；新增 fixture 测试断言失败场景；`node scripts/check-keys.mjs`、相关单测与全量 `lib/live/*.test.js` 通过 | 单测 |
| AC-I18N-COVERAGE-GUARD-03 | 回归与文档 | 完成上述改动后 | changelog.d 碎片写背景、修改点、覆盖 code 数量与验证数字；运行全量检查 | `node scripts/check-keys.mjs` 通过并输出新增覆盖数量（含 `status.*` 等）；`node --test lib/store.test.js lib/live/*.test.js`、`node --test scripts/release.test.mjs`、`node scripts/build-client.mjs --check`、`node --check index.js`、`npm run types`、`npm run check:js`、`node scripts/render-check.mjs` 全部通过；不升版本、不改 CHANGELOG | 单测 |
