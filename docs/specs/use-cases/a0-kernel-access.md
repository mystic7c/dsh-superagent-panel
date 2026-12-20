# A0-A 独立内核目标授权变更入口

## 背景

独立内核目录的插件入口已按「根目录 → 运行副本 `legacy/runtime/state` → 迁移快照 `legacy/state`」解析 `goal-access.json` 并失败关闭坏策略；但根目录被内核存储校验拒绝写旧 Engine 文件，兼容入口也没有授权变更入口，操作者无法给独立模式下的目标授予或收紧读取权限。本规格要求提供单控制者下的授权变更命令、不可变审计记录与生效路径，并保持既有读取约束。

## UC-KERNEL-ACCESS 独立内核目标授权变更

| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |
| --- | --- | --- | --- | --- | --- |
| AC-KERNEL-ACCESS-01 | 授权读取与变更命令 | 独立内核目录需要授予/收紧某些目标（或无限制恢复）的读取权限 | `kernel-control.mjs` 新增 `access-show` 与 `access-set /abs/policy.json`（或等价命令），并在 `KernelControl` 暴露对应方法：读取/写入有效目标访问策略（沿用 `goal-access.json` 的 `version: 1`、`goals: { [goalId]: peerIds[] }` 结构与校验），操作者与原因必填（输入文件受既有私有文件校验约束） | 坏结构/非法 peer/未知字段/超大输入拒绝；相同策略重复写入幂等不重复追加审计；每次实际变更写一条不可变审计记录（操作者、原因、变更前后摘要、时间、修订）并可经 `access-show` 回读；未迁移/回滚目录与已关闭指针按既有内核错误拒绝；命令持控制者锁，不能绕过单写者 | 契约 |
| AC-KERNEL-ACCESS-02 | 生效位置与读取边界 | 变更对插件 HTTP 入口立即生效并在重启后保持 | 有效策略写入内核允许的私有位置（如运行副本 `legacy/runtime/state/goal-access.json` 或内核表投影），不得在根目录写旧 Engine 文件；`goal-access.js` 解析顺序与失败关闭语义保持不变 | 新策略立即约束已认证 Peer 与旧登录会话/链接：未授权目标返回 404、跨目标全局响应 403、坏策略 503；撤权后旧链接不能再读，重启后保持；无策略时沿用宿主认证边界；独立模式从 `live-state.json` 解析工单/Run 目标归属与 `canCancelRequiredTask` 行为保持；未迁移目录写入授权按 `KERNEL_LEGACY_NOT_MIGRATED` 等既有错误拒绝 | 单测 |
| AC-KERNEL-ACCESS-03 | 回归与文档 | 完成上述改动后 | 补测试、changelog.d 碎片；更新 A0 存储分片/控制说明与 `docs/ac-orch-progress.md` 相关条目 | 新增测试覆盖授予、收紧、幂等、坏策略失败关闭、重启与迁移目录插件路由；既有 Host 测试、发布工具、渲染检查与完整 gates 通过；不升版本、不改 CHANGELOG | 单测 |
