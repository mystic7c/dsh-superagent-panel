# 方法协议常量与 SPEC 文档解析（S0 基础）

## 背景

依据 `docs/plans/methodology-implementation.md` §5.1 与 §6.4（S0）：把方法协议从文档约定变成机器可读的 Method Pack 常量与纯函数解析器，作为后续 registry/probe、契约冻结、提示词与闸门检查的共同基础。`parseAcTable` 的既有六列契约与行为保持不变。

## UC-METHOD-PACK 方法协议常量与规范 SPEC 解析

| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |
| --- | --- | --- | --- | --- | --- |
| AC-METHOD-PACK-01 | Method Pack 常量与校验 | 需要内置方法协议默认值，或仓库配置携带未知 protocol/profile | 引入 `lib/method/sa-method.v1.js`（`METHOD_PROTOCOL='sa-method/1'`、`METHOD_PROFILE='sa-method@1'`、冻结 `METHOD`：specs kind/dir/registry、scenarios idPattern/requireKinds/evidenceTypes、review 四维、risk highGlobs/mediumGlobs、checks builtin:*、autonomy 默认）与 `lib/method/index.js` 统一导出；提供配置校验纯函数（未知 protocol/profile 返回失败错误、缺省取默认） | 常量与默认值符合 §5.1 且冻结不可改；`lib/method/index.js` 导出协议常量、METHOD 与校验函数；未知 protocol/profile 被 fail-closed 拒绝并带具体字段与值；缺省配置返回内置默认；新增单测覆盖 | 单测 |
| AC-METHOD-PACK-02 | parseSpecDoc 文档解析 | 传入带 YAML frontmatter 的规范 SPEC 文档，或缺字段/非法 status/缺必备章节的文档 | 在 `lib/live/specs.js` 新增 `parseSpecDoc(markdown, options)`：解析 frontmatter（spec_id/version/status/ownership/risk/supersedes/related）、校验 status 仅 Draft/Ready/Superseded、校验 §6.1 十节必备章节（允许标题别名，不适用写「不涉及」）、复用 `parseAcTable` 解析第 7 节六列场景表 | 合法文档返回 `{ok:true, meta, sections, acs, uses}`；缺 frontmatter/字段/章节或非法 status 返回 `{ok:false, error:{line, message}}` 且行号为 1 起；重复 AC 编号、未知证据类型等沿用严格行号诊断；错误不抛底层异常；新增 `lib/live/method-spec.test.js` 覆盖 | 单测 |
| AC-METHOD-PACK-03 | 兼容回归与文档 | 完成上述改动后 | 保留 `parseAcTable` 既有行为与既有测试不变；补 changelog.d 碎片说明背景/修改点/验证数字；运行完整检查 | `lib/live/specs.test.js` 等既有测试全部通过；新增测试通过；changelog.d 碎片格式合法；`node --test lib/live/*.test.js`、`node scripts/check-keys.mjs`、`node scripts/build-client.mjs --check`、`node scripts/gates.mjs` 通过；不升版本、不改 CHANGELOG | 单测 |
