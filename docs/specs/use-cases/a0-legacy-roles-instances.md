# A0-A 旧 roles.json 岗位与实例并入内核

## 背景

旧 Engine 状态目录的 `roles.json` 保存版本化岗位定义与 Agent 实例（含 `legacy-bot` 来源岗位快照与实例任务）。独立内核兼容层目前只把旧 `worker-bots.json` 的 Bot 映射为不可变 `legacy-bot` 岗位快照（`kernel_legacy_roles`），旧 `roles.json` 的岗位定义与实例尚未并入内核表，只读投影里的岗位/实例计数不完整，回滚门槛也不把这份兼容事实算进去。本规格要求以不可变快照方式把旧 `roles.json` 的岗位定义与实例并入内核（schema 升级），可幂等重放与冲突拒绝，不补造历史，权限与回滚门槛与既有兼容事实一致。

## UC-LEGACY-ROLES-INSTANCES 旧岗位与实例并入

| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |
| --- | --- | --- | --- | --- | --- |
| AC-LEGACY-ROLES-INSTANCES-01 | 旧岗位定义并入内核表 | 迁移完成的独立内核目录需要投影旧 `roles.json` 的岗位定义 | 内核 schema 升级（v5→v6 显式升级，旧版本须显式升级不自动改写），新增不可变旧岗位定义表；`kernel-control`/`KernelControl` 增加映射或合并入口，把迁移快照 `legacy/state/roles.json` 中的岗位（含版本/摘要/来源/状态/`legacyBotId` 等）按原 ID 快照写入 | 幂等重放同快照不重复写入；同 ID 不同摘要/版本冲突拒绝；非法岗位定义（缺版本、坏摘要、非法状态等）拒绝；不新建岗位版本、不补造岗位或实例；缺少 `roles.json` 记为无旧岗位、损坏文件按既有损坏错误拒绝；内核写入的事实参与回滚门槛（阻止回滚），回滚后仍可只读投影但不能写兼容事实 | 契约 |
| AC-LEGACY-ROLES-INSTANCES-02 | 旧实例并入与投影 | 旧 `roles.json` 含 Agent 实例（含已退出/继承/任务关联） | 新增不可变旧实例表，按原 ID 快照保存实例（角色/版本、目标/协同作用域、状态、冻结说明、任务与 Run/工单引用、退出/继任信息等）；`legacy-state`/`legacy-roles` 只读投影返回完整岗位/实例及计数并标记来源（如 `source: legacy-roles`） | 同快照重放幂等、异内容冲突；实例仅供只读投影，内核岗位/实例写命令不得修改或删除旧实例；缺少 `roles.json` 时投影为空不报错；坏文件与私有目录校验按既有错误处理。单测覆盖重复、冲突、损坏与投影字段 | 单测 |
| AC-LEGACY-ROLES-INSTANCES-03 | 回归与文档 | 完成上述改动后 | 补 `lib/live/*.test.js` 回归（含 schema 升级、CLI/服务层、迁移目录插件路由只读投影）；补 changelog.d 与 `docs/ac-orch-progress.md`/A0 说明更新；运行完整检查 | 既有旧 Bot 映射/旧工单动作/旧运行副本与主机测试不回退；`node --test lib/live/*.test.js`、`node --test scripts/release.test.mjs`、`node scripts/render-check.mjs`、`node scripts/gates.mjs` 通过；不升版本、不改 CHANGELOG | 单测 |
