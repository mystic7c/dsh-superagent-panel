---
type: feat
title: 独立内核目标访问授权变更入口
---
背景：独立内核迁移目录的目标读取权限此前只能手工改运行副本策略文件，缺少持单控制者锁的授权变更命令、操作者归因与不可变审计；根目录旧 Engine 文件被内核存储拒绝，坏策略/账本需失败关闭且不能破坏迁移快照与现有 HTTP 404/403/503 边界。

修改点：新增共享纯规则 `lib/goal-access-policy.js`（严格 v1 校验、规范 JSON/SHA-256、`goals` 与可选 `requiredTaskCancellers` 去重排序、未知字段与非法 peer 拒绝、64 KiB 上限），`lib/live/goal-access.js` 改为复用同一解析并保持缺策略认证边界、坏策略 503、未授权 404、全局 403 与 `canCancelRequiredTask` 语义。新增 `lib/orchestration/access-policy.js`：`KernelControl.accessShow/accessSet` 与 `scripts/kernel-control.mjs access-show|access-set /abs/policy.json` 在单控制者锁与迁移/回滚守卫下读写有效策略，输入严格为 `{operator,reason,policy}` 且操作者与原因必填，输入文件单次 fd 校验绝对路径/O_NOFOLLOW/普通文件/属主/不可他人写/64 KiB；`requiredTaskCancellers` 省略继承当前策略、显式 `{}` 清空。实际变更才按需装配私有运行副本并只写 `legacy/runtime/state/goal-access.json`（0600，临时文件+fsync+原子替换），不写根目录旧文件也不改 `legacy/state` 快照；规范策略相同幂等且不增审计、不装配副本。追加式不可变审计账本 `goal-access-ledger.json` 记录 revision/时间/操作者/原因/前后摘要/前条摘要/自身摘要，提交日志 `.goal-access-journal.json` 按“日志落盘→替换策略→替换账本→删除日志”提交并在下次锁内恢复或返回 `KERNEL_ACCESS_RECOVERY_REQUIRED` 失败关闭；新增错误码 `KERNEL_ACCESS_INPUT_INVALID`/`KERNEL_ACCESS_POLICY_CORRUPT`/`KERNEL_ACCESS_LEDGER_CORRUPT`/`KERNEL_ACCESS_SHADOWED`/`KERNEL_ACCESS_RECOVERY_REQUIRED`，未迁移/回滚/锁占用沿用既有内核错误，根目录有效策略遮蔽时 show 报告实际来源而 set 拒绝写入。插件 HTTP 与重启保持不改业务路由、schema 或客户端；`docs/plans/a0/storage-slice.md` 与 `docs/ac-orch-progress.md` 补对应说明，不升 `package.json` 版本、不改 `CHANGELOG.md`。

验证：新增 `lib/live/kernel-access.test.js` 6 项覆盖授予/收紧/恢复、`requiredTaskCancellers` 继承/清空、规范幂等与审计不增、审计字段与不可变回读、坏输入与不安全文件拒绝、锁/关闭句柄/未迁移/回滚/根遮蔽/坏策略/坏账本/日志崩溃恢复、迁移目录插件路由即时生效/撤权/坏策略 503/重启保持、快照与 manifest 未变及文档检查；`node --test lib/live/*.test.js` 2333/2333、`node --test scripts/release.test.mjs` 12/12、`node scripts/render-check.mjs` 791 项通过（另跳过 1 项 UAT 归属夹具），语法/构建一致性/词条/类型/checkJs/文档/方法检查通过。
