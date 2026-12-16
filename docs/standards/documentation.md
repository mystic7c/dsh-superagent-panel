# 文档规范

文档分层遵循 `AGENTS.md` 的「文档分层」；本文件补充方法包相关约定。

## 分层与入口

- 根 `README.md` 只留概览、安装、快速开始摘要与索引。
- 设计、流程、配置与排障写入 `docs/`；方法协议入口见 `docs/plans/methodology-implementation.md`，
  文档导航见 `docs/README.md`，自开发操作见 `docs/self-development.md`。
- 方法规范集中在 `docs/standards/`：方法、架构、测试、文档四份；只引用协议与业务文档，不复制业务契约。
- SPEC 与登记表按 `sa-method.json` 的 `specs.dir` / `specs.registry` 放置与登记。

## 链接与变更记录

- `docs/**` 与根 `README.md` 中的本地 Markdown 链接必须指向仓库内存在的文件；`builtin:docs` 会逐条校验。
- 每个改动在 `changelog.d/` 新增碎片（格式见 `changelog.d/README.md`），正文包含「背景 / 修改点 / 验证」；
  不升 `package.json` 版本，不直接改 `CHANGELOG.md`，发布由 `scripts/release.mjs` 聚合。
- 证据材料登记在 `docs/evidence/`，只读、脱敏、可定位；目录存在性与约定由 `builtin:docs` 检查。
