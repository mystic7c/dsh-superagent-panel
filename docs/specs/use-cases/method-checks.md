# 内置 Method 闸门检查（S3）

## 背景

依据 `docs/plans/methodology-implementation.md` §7.5：在 `lib/method/check.js` 实现 `builtin:trace`、`builtin:architecture`、`builtin:docs`，由执行器在闸门阶段按仓库 method 配置自动并入；现有闸门 `acIds` 与 `acResults` 契约不变。

## UC-METHOD-CHECKS 内置 method 闸门检查

| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |
| --- | --- | --- | --- | --- | --- |
| AC-METHOD-CHECKS-01 | trace/architecture/docs 检查器 | spec-v1 工作树存在未覆盖/未知场景 ID、架构依赖违规（含 baseline 既有偏差）、或文档/changelog 缺口 | 在 `lib/method/check.js` 实现纯函数检查器：`builtin:trace` 校验每个场景 ID 至少在 `scenarios.testGlobs` 文件或声明的闸门 acResults 中出现、未知 ID 报错、报告未覆盖场景；`builtin:architecture` 按配置/architecture 规则检查 import 方向、分层与循环，读取 baseline 只阻塞新增违规，无配置跳过；`builtin:docs` 校验 changelog 碎片格式、文档链接与 evidence 目录约定 | 各检查返回确定性的 `{ok, errors}` 且错误带 `file:line`；trace 覆盖表与未覆盖列表准确；architecture 对 baseline 中已有违规放行、对新增违规阻塞；docs 检查可定位错误；新增单测覆盖正反例 | 单测 |
| AC-METHOD-CHECKS-02 | 执行器自动并入闸门 | 工作流目标进入 gates 阶段，仓库配置了 method checks 或命令覆盖 | 执行器在现有闸门阶段按仓库 method 配置自动并入方法检查；`checks.*` 可为 `builtin:*` 或在工作树执行的命令覆盖（只收窄不关闭硬校验）；现有 `acIds` + gate `acResults` 语义不变；方法检查失败阻止提交/推送/交付并按现有失败分类处理 | 启用 method 的仓库 gates 输出包含方法检查结果；命令覆盖在候选工作树执行并记录退出码/输出；失败闸门阻止推进且不误归为代码缺陷；未启用 method 的仓库闸门行为不变；新增测试覆盖 | 契约 |
| AC-METHOD-CHECKS-03 | 回归与文档 | 完成上述改动后 | 补 changelog.d 碎片说明背景/修改点/验证数字；运行完整检查 | 既有 gate-evidence/executor 测试全部通过；新增测试通过；`node --test lib/live/*.test.js`、`node scripts/check-keys.mjs`、`node scripts/gates.mjs` 通过；不升版本、不改 CHANGELOG | 单测 |
