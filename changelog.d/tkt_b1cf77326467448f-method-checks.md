---
type: feat
title: 内置 method 闸门检查与执行器自动并入（UC-METHOD-CHECKS）
---
背景：S3 需要把方法检查接入闸门阶段，让 trace / architecture / docs 三类内置检查与仓库命令覆盖真正阻断不合格工作树（docs/plans/methodology-implementation.md §7.5）。

修改点：
- `lib/method/check.js`、`lib/method/index.js`：新增 `checkTrace`（spec-v1 场景覆盖、未知 ID、未覆盖、testGlobs 与声明 acIds 闸门的 acResults 证据，非 spec-v1 确定性跳过）、`checkArchitecture`（import 方向/分层规则、循环依赖、baseline 仅放行既有违规并报告新增/失效违规，无规则跳过）、`checkDocs`（changelog.d 碎片格式与背景/修改点/验证小节、docs/README 本地链接、evidence.dir 约定）；统一返回确定性排序的 `file:line` 诊断，配置错误不抛异常。
- `lib/method/sa-method.v1.js`：method 覆盖扩展 `scenarios.testGlobs`、`architecture`（baseline/rules 最小 DSL）、`evidence.dir`；`checks.*` 校验为对应 `builtin:*` 或仓库命令，拒绝禁用值与错配 builtin。
- `lib/live/executor.js`、`lib/live/repos.js`、`lib/live/config.js`：按仓库有效 method 在闸门阶段（执行/续跑/发布）自动并入 `method:spec/trace/architecture/docs`，`checks.*` 仓库命令在候选工作树执行并记录退出码/输出/耗时；`enforce` 失败走现有 `gate_failed` 人工等待路径阻止提交/推送/交付，`shadow` 只记录告警不阻断；未显式配置 method 的仓库行为不变，既有 `acIds`/`acResults` 契约不变。
- `lib/live/method-check.test.js`、`lib/live/method-config.test.js`、`lib/live/executor.test.js`：补充三类检查正反例、method 配置校验与执行器自动并入/命令覆盖/失败阻断/shadow/旧仓库回归用例。

验证：
- `node --test lib/live/method-check.test.js`：10/10 通过。
- `node --test lib/live/method-config.test.js`：10/10 通过。
- `node --test --test-name-pattern="method|legacy ac-table" lib/live/executor.test.js`：5/5 通过。
- 全量闸门由执行器运行（本节点未运行部署/导出脚本）。
