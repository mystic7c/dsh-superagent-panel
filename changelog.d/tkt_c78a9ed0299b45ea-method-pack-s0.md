---
type: feat
title: 新增方法协议基础常量与 SPEC 文档解析
---
背景：方法协议此前只停留在文档约定，SPEC 文档的 frontmatter、十节必备章节与场景表缺少统一的机器可读解析入口（docs/plans/methodology-implementation.md §5.1/§6.4，S0）。

修改点：新增 `lib/method/sa-method.v1.js` 与 `lib/method/index.js`，提供 `sa-method/1`、`sa-method@1` 协议常量、深度冻结的 `METHOD` 默认值以及 `validateMethodConfig`（缺省取默认，未知 protocol/profile fail-closed 并带字段与值，合法配置深合并且不污染入参或 `METHOD`）；在 `lib/live/specs.js` 新增 `parseSpecDoc`，解析零依赖 YAML 子集 frontmatter、校验十节必备章节（支持标题别名、忽略 fenced code 块中的标题）、复用六列 AC 表解析并将错误行号换算为文档绝对行号，永不抛底层异常；保持 `parseAcTable` 行为不变。新增 `lib/live/method-spec.test.js` 覆盖 AC-METHOD-PACK-01/02/03。不改 Host 路由、客户端源码与构建产物，不升版本、不改 CHANGELOG。

验证：`node --test lib/live/method-spec.test.js` 8/8；`node --test lib/live/*.test.js` 2013/2013；`node --test scripts/release.test.mjs` 12/12；`npm run types`、`npm run check:js`、`node --check index.js`、`node scripts/build-client.mjs --check`、`node scripts/check-keys.mjs`、`node scripts/render-check.mjs`、`node scripts/check-docs.mjs` 均通过；`node scripts/gates.mjs` 14/14 闸门通过。
