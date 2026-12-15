# 仓库与全局 Method 配置归一化（S0/S1）

## 背景

依据 `docs/plans/methodology-implementation.md` §5.2 与 §5.3：`live.json` 增加全局 `method` 默认与 `repo.method` 覆盖，`repos.js` / `live-json.js` 负责归一化、保存校验与快照；旧配置缺省行为保持 `ac-table` 兼容。

## UC-METHOD-CONFIG 仓库与全局 method 配置

| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |
| --- | --- | --- | --- | --- | --- |
| AC-METHOD-CONFIG-01 | 全局 method 与 repo.method 合并 | live.json 配置全局 `method:{profile,mode}` 与 `repo.method` 覆盖（profile、paths、checks、risk、mode），或配置未知 protocol/profile | 在 `lib/live/repos.js` 与 `lib/live/live-json.js` 增加 method 归一化与保存校验，按「系统硬约束 > repo.method > 全局 method > 内置默认」合并；支持 `specs.kind='spec-v1'` 与相对 `dir`/`registry` 校验（拒绝绝对路径与 `..`）；`mode` 仅 enforce/shadow，默认 enforce；现有 `specs:null` 关闭语义不变 | 合并结果符合优先级且不放宽系统硬约束；未知 protocol/profile 在保存校验时拒绝并带字段错误；绝对路径/`..` 被拒绝；旧配置缺省按 ac-table/内置默认兼容；`updateLiveConfig`/`updateRepoDefinition` 保存走校验并写 `snapshotLiveConfig` 快照；新增/扩充 live-json/repos 测试覆盖 | 契约 |
| AC-METHOD-CONFIG-02 | 快照与活动记录 | 通过配置更新保存 method 变更 | 保存配置时记录配置快照与活动/差异，读取投影能反映生效的 method profile 与 mode | 配置保存后快照存在且包含 method 配置；读取视图返回生效 method；失败保存不污染现有配置；新增测试覆盖 | 单测 |
| AC-METHOD-CONFIG-03 | 兼容回归与文档 | 完成上述改动后 | 补 changelog.d 碎片说明背景/修改点/验证数字；运行完整检查 | 既有 live.json/repos 测试全部通过；新增测试通过；`node --test lib/live/*.test.js`、`node scripts/check-keys.mjs`、`node scripts/gates.mjs` 通过；不升版本、不改 CHANGELOG | 单测 |
