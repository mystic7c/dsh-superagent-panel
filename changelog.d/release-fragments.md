---
type: feat
title: 发布流程：变更碎片与发布时定版（下一个版本从 1.6.0 起）
---
**背景**：每次改动都升一个 patch 并往 CHANGELOG 顶部加节，1.5.x 一个 minor 累积了 341 个版本（单日 114–121 个），
版本号退化成提交计数器，CHANGELOG 膨胀到 8400 行；并行分支还经常在版本号与 CHANGELOG 顶部冲突。

**修改点**
- 新增 `changelog.d/`：每个改动只写一个碎片（frontmatter `type`/`title` + 背景/修改点/验证），不升版本、不改 CHANGELOG。
- 新增 `scripts/release.mjs` 与 `scripts/release-lib.mjs`：发布时聚合碎片、按最高类型定版（breaking→major、feat→minor、
  其余→patch）、同步 `package.json`/`package-lock.json`、删除碎片并跑 gates；任一步失败会恢复全部文件。
- `scripts/check-docs.mjs` 改为要求 `package.json` 版本等于 CHANGELOG 最新发布节，并校验碎片格式；`release/*` 分支
  不允许残留未聚合碎片。`npm run gates` 与 `ci.yml` 增加 release 工具测试。
- 1.x 旧历史按 minor 归档到 `docs/changelog/`；本次改动本身也以碎片记录，下个发布由 `release.mjs` 聚合为 1.6.0。
- 提交信息改为 `fix(<工单号或模块>): …` / `feat(...)`，不再带版本号。

**验证**：`node --test scripts/release.test.mjs` 12/12；`npm run gates` 14/14（181.2 秒，Host 1158/1158）；
`node scripts/check-docs.mjs` 通过（CHANGELOG 最新发布节 1.5.340，1 个待发布碎片）。
