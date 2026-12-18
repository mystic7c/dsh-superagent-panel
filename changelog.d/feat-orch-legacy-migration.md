---
type: feat
title: 旧 Engine JSON 支持只读预览、显式快照迁移与内嵌兼容入口守卫
---
背景：A0-A 仍缺旧 Engine JSON 的单写者迁移、兼容入口与回滚。旧状态目录是多个 JSON 台账与目录的集合，迁移必须先确认没有在飞工作与未知预留、生成可核对的一致性快照，并保证迁移失败/回滚不会覆盖新事实或让内嵌 Engine 成为第二个写者。

修改点：schema 升至 4，新增 `kernel_migrations` 表记录迁移身份（快照摘要、清单摘要、源目录、条目数/字节数、完成/回滚状态与原因）；schema 1/2/3 须显式 `upgrade: true`，v3→v4 仅补表并保留既有运行；状态目录允许私有 `legacy/` 目录并按 `artifacts/` 同样校验。新增 `lib/orchestration/legacy.js`：`previewLegacyState` 只读遍历已知旧材料并计算排序清单与 SHA-256 快照摘要，输出版本/计数/来源水位/受影响仓库与群/旧 Bot 身份/排除项/告警，并把在飞工单、打开实例 Run、协调唤醒、`reserved`/`unknown` 预留、阻塞台账、未知或摘要不符模板、缺失依赖、损坏 JSON、未识别条目与符号链接列为阻塞；`migrateLegacyState` 在空闲独立目标持锁复制快照到 `legacy/state/`、写 `legacy/manifest.json` 并逐文件复核后记录迁移行（同快照幂等，异快照/目标繁忙/路径重叠拒绝，失败保留快照与 `legacy/failure.json`）；`verifyLegacyMigration` 重算清单与文件摘要并拒绝篡改；`rollbackLegacyMigration` 仅在无迁移后配置/运行/事件/回执时标记 `rolled_back` 并保留快照，之后该目录拒绝新运行/配置与再次迁移。`KernelControl`/`scripts/kernel-control.mjs` 新增 `migrateLegacy`/`verifyMigration`/`rollbackMigration`/`migration` 与 CLI `preview-legacy`/`migrate-legacy`/`verify-migration`/`rollback-migration`、`status.migration`。兼容入口：`kernelStatePresent` 识别含 `kernel.sqlite`/`kernel-owner.sqlite` 的目录，内嵌 `Engine.load()` 在任何读写前抛 `KERNEL_INDEPENDENT_MODE`，插件入口对未就绪状态返回带原因 503 且不启动第二写者；`openKernelStore` 继续拒绝旧 Engine 材料目录。

验证：新增 `lib/live/legacy-migration.test.js` 25 项：只读预览计数/摘要/不改源目录、各阻塞注入（在飞工单与 Run、预留/唤醒、未知与摘要不符模板、缺失依赖、阻塞台账、损坏记录、未知条目、符号链接、不安全源目录）、显式迁移与幂等重放、篡改与不匹配、目标繁忙/冲突/源目标重叠、回滚门槛与幂等、回滚后拒绝新运行/配置、CLI 端到端、schema v3→v4 升级、内嵌 Engine 与插件入口拒绝内核目录。Host 2267/2267、发布工具 12/12、渲染 792 项通过（另跳过 1 项 UAT 归属夹具），完整 gates 通过。迁移只冻结快照与迁移身份，旧领域兼容执行层、带在飞任务交接、真实业务后端/产物与真实服务重启未做。
