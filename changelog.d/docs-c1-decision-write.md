---
type: docs
title: 人工决定写路径落盘实测（确认候选版本）
---
背景：此前的 UI 复核只做到「表单可打开、按钮按条件禁用」，人工决定的写路径（服务端落盘、回执、UI 回读）没有实测；C1 验收要求「能作出一次实际决定」并有回执可查。

修改点：只在文档与证据里记录一次真实提交，不改产品代码。在隔离实例上对 G-000002（真实 C1 归档物料复刻载体）走完 UI 的「确认候选版本」，落盘 `dec_e8019ca4759e437b.json`（`decision=confirm`、`target=e8ce7f5`、`contractRevision=3`、`actor=local-operator/panel`、`at=2026-12-14T05:31:27.191Z`），`workflow/G-000002/state.json` 的 `contract.confirmedAt/confirmationRef` 同步更新，UI 回读时间戳与记录逐字一致。

验证：`goals.json` 哈希 `5b83d3…` → `d022aa…`；新增 `workflow/G-000002/records/dec_e8019ca4759e437b.json`。真实状态当前没有 goals，所以没有在真实 `live.json` 上落决定；载体仓库缺 `docs/specs/use-cases`，写入后契约 AC 列表为空（验收 0/0）属载体缺文件。AC 级人工决定与决定回滚入口未验。证据在 `verification/c1-write-2026-12-14/`（gitignore）。
