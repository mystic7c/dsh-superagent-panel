# 方法规范（Method Pack）

本仓库自身采用 `sa-method/1`（`sa-method@1`）方法包。协议、SPEC 格式、风险分级与迁移顺序的唯一权威见
`docs/plans/methodology-implementation.md`；本文件只说明本仓库的落地约定，不复制业务契约。

## 配置与检查

- 仓库方法配置：`sa-method.json`（`protocol`、`profile`、`specs`、`scenarios.testGlobs`、`risk`、`checks`、`architecture`、`evidence`）。
- 规范 SPEC 目录：`docs/specs/ui`；登记表：`docs/specs/registry.json`。
- 本地与 CI 同源检查命令：`node scripts/check-method.mjs`，按顺序运行 `builtin:spec`、`builtin:trace`、
  `builtin:architecture`、`builtin:docs`。
- `builtin:architecture` 当前只配置基线占位（`docs/standards/architecture-baseline.json`）且未配置规则，检查确定性跳过并说明原因；
  新增架构规则时同步把既有违规写入基线，基线只放行存量、不阻断新增。

## 风险与证据

- 风险分级 `L/M/H` 与高风险路径 glob 以 `sa-method.json` 的 `risk` 为准。
- 场景编号沿用 METHOD profile 默认模式：高风险 `-H`、异常 `-E`、不变式 `-INV`；每条 SPEC 至少保留一条「人工」证据场景。
- 证据类型只使用内置值：`单测`、`契约`、`UAT`、`人工`；人工不可由程序冒充。
- 证据目录为 `docs/evidence/`，只登记只读、脱敏、可定位的材料。

## shadow 到 enforce

- 既有 `ac-table` 仓库与 `docs/specs/use-cases/*` 保持兼容，不因本方法包改变。
- 运行态切换先以 `mode: "shadow"` 观察（告警不阻断），稳定后再切 `"enforce"`（失败阻断提交/推送/交付）；
  切换记录保留在 `live.json` 快照、工单 run 与目标活动台账中。
- 运行态方法配置仍由 `live.json` 仓库项的 `method`/`specs` 解析；`sa-method.json` 目前只被 `scripts/check-method.mjs`
  与本地/CI 读取。
