---
type: fix
title: 扩展 i18n 词条覆盖守护到 Host 全部程序 twin code
---
背景：`scripts/check-keys.mjs` 原先只盘点 7 个 Host 文件的旧前缀正则与 `index.js` 的 `routes.*`，共 430 个 `reason.*` code；`status.*`、`verification.*`、`ledger.*` 以及多段点分 code 未纳入，词条缺失、中英占位符不一致、Host `values` 键错配或 `i18n.js` 源码重复 key 都可能漏过闸门。

修改点：
- `scripts/check-keys.mjs` 拆出可导出纯函数（`extractHostI18nCodes`、`checkReasonCoverage`、`findDuplicateDictionaryKeys`、`checkClientKeyCoverage`、`runChecks`），仅在直接执行时运行 CLI；用 TypeScript AST 从 `lib/live/*.js`（排除测试）与 `index.js` 的对象 `code:` 字段、三元/数组/helper 返回及 `routeI18n('family.*')` 参数提取全部稳定点分 code（不限定前缀），排除配置键、动作名、文件名、注释、比较表达式、裸错误码等非 code 上下文；动态拼接与动态 `values` 记为静态边界而非覆盖。
- 校验每个 Host code 在 `client/src/i18n.js` 的 `reason.<code>` 中英词条齐全、中英占位符集合一致、静态 Host `values` 键与词条占位符一致，并在源码 `TEXT` 对象字面量层检测重复 key；既有字面 key、PAGE_TEXT、动态家族、phase 漂移、zh/en 差异检查与统计保持不变。
- 输出保留原有统计并新增 Host code 家族覆盖统计与静态边界数量，缺失词条指明 code 与缺失语言，非零退出并聚合全部失败。
- 新增 `lib/live/check-keys.test.js` fixture 回归测试；更新脚本注释、`docs/self-development.md` 与 `CONTRIBUTING.md` 的闸门说明。

覆盖结果：Host 稳定 code 由 430 增至 503（覆盖 8 个家族：engine 45、executor 49、goals 139、ledger 1、routes 54、status 58、verification 14、workflow 143；585 处静态 twin 出现，2 处动态 code 边界为 helper/透传引用，其字面变体已在返回点静态枚举，0 处动态 values 边界）。既有统计：1500 literal keys / 1065 shared / 2128 page-local。

验证：`node --check index.js` 通过；`node scripts/build-client.mjs --check` 通过（32 modules，1,239,686 bytes）；`node scripts/check-keys.mjs` 通过（1500 literal / 1065 shared / 2128 page-local / 503 Host reason codes，静态边界 2 dynamic code / 0 dynamic values）；`npm run types`、`npm run check:js` 通过；`node --test lib/store.test.js lib/live/*.test.js` 1937 pass / 0 fail（含新增 `lib/live/check-keys.test.js` 8 项）；`node --test scripts/release.test.mjs` 12 pass / 0 fail；`node scripts/render-check.mjs` 641 checks / 0 failed / 1 skipped；`node scripts/check-docs.mjs` 通过（8 labels，30 pending fragments）。未升 `package.json` 版本，未改 `CHANGELOG.md`。
