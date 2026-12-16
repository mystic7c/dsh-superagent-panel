---
type: feat
title: Method Registry S0：spec-v1 仓库校验与 builtin:spec 检查器
---
背景：Method Pack 的 spec-v1 仓库需要可复现的 registry/frontmatter/场景/链接校验，面板探测与后续执行器闸门必须共用同一套判定。

修改点：
- `lib/live/specs.js`：`probeSpecRepo` 按 `repo.specs.kind` 分支，新增 `spec-v1` 分支（`probeSpecV1` / `validateSpecV1Core` / `validateSpecV1Tree`）：递归扫描 `specs.path` 下 SPEC，校验 registry、frontmatter 一致性、ownership 唯一、场景 ID 全局唯一、`requireKinds`、至少 5 条 AC 与至少 1 条「人工」AC、`Superseded` 替代者、本地 Markdown 链接与仓库内路径，返回 `specs`/`acCount`/`acs`/`uses`/`digest`/`gaps`/`error`/`methodProfile`/`methodDigest`，使用按 ref sha 的缓存并在 ref 或输入变化时失效；`ac-table` 分支保持不变。
- `lib/live/live-json.js`：`specsOrThrow` 接受 `spec-v1`，校验 `specs.path` 与 `specs.registry` 为仓库内相对路径并补默认值；未知 kind 仍拒绝。
- `lib/live/repos.js`：`normalizeSpecs` 保留 `spec-v1` 的 `kind`/`path`/`registry`/`idPattern`。
- `lib/method/check.js`：新增纯检查器 `checkSpec`（`builtin:spec`），复用共享校验核心并输出 `file:line` 诊断；`lib/method/index.js` 导出，加入 `tsconfig.check.json`。
- 测试：新增 `lib/live/method-registry.test.js`、`lib/live/method-check.test.js`，扩展 `lib/live/live-json.test.js` 与 `lib/live/repos.test.js`。

验证：`node --test lib/live/*.test.js` 全部 2030 项通过（含新增 17 项）；`npm run check:js`、`npm run types` 通过。
