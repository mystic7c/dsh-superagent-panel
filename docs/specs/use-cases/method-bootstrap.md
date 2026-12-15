# 面板自举与门禁固化（S5）

## 背景

依据 `docs/plans/methodology-implementation.md` §9.5 与 §10 S5：为 `dsh-superagent-panel` 自身补齐 `sa-method.json`、规范文档、registry 与首个正式 spec-v1 SPEC，并把内置方法检查纳入仓库闸门与 CI；保持旧 `ac-table` 兼容与历史目标不受影响。

## UC-METHOD-BOOTSTRAP 面板自举与门禁固化

| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |
| --- | --- | --- | --- | --- | --- |
| AC-METHOD-BOOTSTRAP-01 | 自举方法配置与正式 SPEC | 面板仓库以 spec-v1 方式探测自身方法包 | 新增 `sa-method.json`（protocol/profile/specs/scenarios testGlobs/risk/checks/architecture/evidence 配置）、`docs/standards/*`（方法、架构、测试、文档规范）、`docs/specs/registry.json` 与首个正式 spec-v1 SPEC（如设置影响预览或 i18n-goals-errors 试点，置于 `docs/specs/<domain>/<feature>.md`），使其通过 `builtin:spec` 校验 | `sa-method.json` 符合协议且可被配置归一化接受；`builtin:spec` 对注册的规范 SPEC 返回 ok:true；registry 与正文 frontmatter 一致、路径与链接有效；不修改既有 `docs/specs/use-cases/*` 与历史 AC 编号；新增测试覆盖 | 契约 |
| AC-METHOD-BOOTSTRAP-02 | 闸门与 CI 同步 | 运行 `scripts/gates.mjs` 与 CI 工作流 | 将 `builtin:spec`/`builtin:trace`/`builtin:architecture`（有基线时）/`builtin:docs` 纳入 `scripts/gates.mjs` 与 `.github/workflows/ci.yml`（本地与 CI 同源）；更新 `AGENTS.md`、`docs/README.md`、`docs/self-development.md` 的方法入口说明（只引用不复制业务契约） | gates.mjs 与 ci.yml 均包含方法检查步骤且同一命令；文档入口可定位 `docs/plans/methodology-implementation.md`、`sa-method.json`、`docs/specs/registry.json`；`node scripts/check-docs.mjs` 与 `node scripts/gates.mjs` 全部通过；新增/更新测试覆盖 | 单测 |
| AC-METHOD-BOOTSTRAP-03 | shadow/enforce 兼容与验证 | 面板仓库以 `ac-table` 既有模式运行或切到 `shadow`/`enforce` | 保证默认既有 `ac-table` 配置与历史目标行为不受影响；为切到 spec-v1 的 shadow→enforce 迁移提供配置校验/测试与活动记录；补 changelog.d 碎片并运行完整检查 | 旧配置/旧目标回归测试全部通过；shadow 不阻断而 enforce 阻断的切换有单测/契约测试；`node --test lib/live/*.test.js`、`node scripts/gates.mjs`、CI 所需检查全部通过；不升版本、不改 CHANGELOG | 单测 |
