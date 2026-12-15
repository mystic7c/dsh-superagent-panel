# executor.push-not-allowed 既有词条与原文对齐规格

## 背景

G-000015 碎片记录了一项已知风险：既有 twin `executor.push-not-allowed` 的客户端词条是短句，与 Host 原文长句不一致，当时按
「既有 twin 不改」保留。双语化覆盖守护落地后（`scripts/check-keys.mjs` 503 host codes），该措辞差异仍会让英文界面少掉
「改动已保留在工作树里 / 可打开允许推送后再发布 / 或忽略并清理」的说明，且与 Host 原文语义不一致。本规格有意修正这一条既有词条
（仅此一条），让译文与 Host 原文逐段对应，并补回归断言防止再次漂移。

## UC-I18N-PUSH-NOT-ALLOWED 推送未允许说明对齐

| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |
| --- | --- | --- | --- | --- | --- |
| AC-I18N-PUSH-NOT-ALLOWED-01 | 词条与 Host 原文对齐 | `lib/live/executor.js` 中 `executor.push-not-allowed` 的中文原文与 `client/src/i18n.js` 对应 zh/en 词条 | 注意 Host 有两处共用该 code：`lib/live/executor.js:2721` 短句（设置入口 + 打开后再交付）与 `:3493` 长句（设置入口 + 改动保留在工作树/打开后再发布/忽略清理）。两处 Host 原文一字不改；把客户端 zh/en 词条扩充为同时覆盖两处原文信息的完整译文（设置入口、打开后再交付、改动已保留在工作树、可再发布或忽略清理），保留既有键与占位符 | 两处 Host 原文保持不变且有既有断言；zh 与 en 词条都包含两处原文的全部信息段且占位符一致；其余既有词条不改；`node scripts/check-keys.mjs` 通过（含占位符一致性） | 单测 |
| AC-I18N-PUSH-NOT-ALLOWED-02 | 渲染回归断言 | 客户端英文渲染路径 | 补运行断言：英文渲染 `executor.push-not-allowed` 包含三段说明要素，中文渲染仍为 Host 原文完整句；并同步 `client/index.js` 构建产物 | 新增/更新的单测或 `scripts/render-check.mjs` 断言通过，中文原文与英文三段均被断言；构建产物最新（`build-client --check` 通过） | 单测 |
| AC-I18N-PUSH-NOT-ALLOWED-03 | 回归与文档 | 完成上述改动后 | 在 changelog.d 碎片说明修正这一条既有词的背景、修改点与验证数字；运行全量检查 | `node --test lib/store.test.js lib/live/*.test.js`、`node --test scripts/release.test.mjs`、`node scripts/check-keys.mjs`、`node scripts/build-client.mjs --check`、`node --check index.js`、`npm run types`、`npm run check:js`、`node scripts/render-check.mjs` 通过；docs/specs 台账相关测试（如有）通过；不升版本、不改 CHANGELOG | 单测 |
