# Registry 校验与 spec-v1 探测（S0）

## 背景

依据 `docs/plans/methodology-implementation.md` §5.4、§6.3、§6.4 与 §7.5（S0）：在已有 AC 表解析之上支持 `spec-v1` 规格仓库探测与 registry 一致性校验，并把 `builtin:spec` 作为第一个内置方法检查器。`ac-table` 探测行为必须零回归。

## UC-METHOD-REGISTRY registry 校验与 spec-v1 probe

| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |
| --- | --- | --- | --- | --- | --- |
| AC-METHOD-REGISTRY-01 | spec-v1 probe 分支 | 仓库 `specs.kind='spec-v1'`，规格目录含 frontmatter SPEC 与 `registry.json` | 扩展 `probeSpecRepo(repo)` 按 `repo.specs.kind` 分支：`ac-table` 保持现状；`spec-v1` 扫描 `specs.path` 下 `.md`（排除 README）、读取 `specs.registry`（默认 `docs/specs/registry.json`），校验 registry 与 frontmatter 一致、ownership 不重复、路径存在且在仓库内、场景 ID 全局唯一、Superseded 指明替代者、本地 Markdown 链接有效 | 返回 `{ level, kind:'spec-v1', specsPath, registryPath, specs, acCount, acs, uses, digest, gaps, error, methodProfile, methodDigest }`（level 取 none/draft/complete；specs 每项含 specId/version/status/ownership/path/acCount/missingSections）；合法仓库 `level='complete'`；`specsOrThrow` 接受 `spec-v1` 并拒绝绝对路径或含 `..` 的 path/registry；新增测试覆盖 | 契约 |
| AC-METHOD-REGISTRY-02 | 缺口、诊断与缓存 | spec-v1 仓库缺目录/缺 registry/缺 frontmatter/缺章节/场景类型不足/无人工 AC/少于 5 条 AC/解析错误/ownership 重复/链接失效，或 git ref 变化 | 按缺口分类写入 `gaps` 与首个 `error:{file,line,message}`；`digest` 覆盖全部 SPEC 原文与 registry 元数据且稳定排序；探测沿用按 `origin/<baseBranch>` ref sha 的缓存 | 每种缺口都进入 `gaps`（带文件名/行号等定位信息），没有静默降级；`digest` 在相同输入下稳定、文件或元数据变化时变化；缓存命中与 ref 切换行为有测试；ac-table 旧格式回归测试不变 | 单测 |
| AC-METHOD-REGISTRY-03 | builtin:spec 检查器与回归 | 存在不合规或合规的 spec-v1 工作树 | 在 `lib/method/check.js` 实现 `builtin:spec` 纯检查器（registry/frontmatter/必备章节/六列/场景 ID 唯一/`requireKinds`/人工 AC/链接），失败以 `file:line` 返回；补 changelog.d 碎片并运行完整检查 | 不合规输入返回 ok:false 与可定位 `file:line` 错误；合规工作树 ok:true；新增单测覆盖正反例；`node --test lib/live/*.test.js`、`node scripts/gates.mjs` 等完整检查通过；不升版本、不改 CHANGELOG | 单测 |
