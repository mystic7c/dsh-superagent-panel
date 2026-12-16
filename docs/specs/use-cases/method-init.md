# 方法初始化入口与 probe 合规报告（S1）

## 背景

依据 `docs/plans/methodology-implementation.md` §7.7 与 §9（新仓库接入/升级）：提供可幂等复用的方法初始化草稿工单入口与仓库 probe 的 method 合规报告，并保持 API 向后兼容。

## UC-METHOD-INIT 方法初始化与 probe 报告

| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |
| --- | --- | --- | --- | --- | --- |
| AC-METHOD-INIT-01 | method.init 动作 | 新仓库未配置 `sa-method.json`/spec-v1，或升级仓库方法包 | 新增 `method.init` 目标动作（内部复用 `spec.draft` 的工单创建/幂等/审计逻辑），创建或复用方法初始化草稿工单，正文为 Method Pack 初始化模板：`sa-method.json`、`docs/standards`、`docs/templates`、`docs/specs/registry.json` 与用例规格骨架及现有 AC 缺口；错误码带 `errorI18n` twin | 首次调用创建/复用初始化草稿工单且重复调用幂等不重复建单；工单正文包含全部要求产物与缺口说明；enforce/shadow 模式行为有区分或记录；错误响应带稳定 errorI18n 与原文；新增 API/单测覆盖 | 契约 |
| AC-METHOD-INIT-02 | probe 合规报告与双语 | 调用仓库 probe 或目标草案卡读取 method 信息 | `POST engine/repo/:id/probe` 响应新增 `method` 合规报告（兼容新增字段，不破坏旧字段）；目标草案/确认卡数据包含 method profile/digest/risk 与缺口提醒；新错误/状态/标签补 `client/src/i18n.js` 中英词条 | probe 响应含 `method` 报告且旧响应字段保留；草案卡数据含方法信息；中英词条齐全、占位符一致，`node scripts/check-keys.mjs` 通过；新增 API/render 断言覆盖 | 单测 |
| AC-METHOD-INIT-03 | 回归与文档 | 完成上述改动后 | 补 changelog.d 碎片说明背景/修改点/验证数字；重建客户端产物（若改 client/src）；运行完整检查 | 既有 API 与 i18n 测试全部通过；新增测试通过；`node --test lib/live/*.test.js`、`node scripts/check-keys.mjs`、`node scripts/build-client.mjs --check`、`node scripts/render-check.mjs`、`node scripts/gates.mjs` 通过；不升版本、不改 CHANGELOG | 单测 |
