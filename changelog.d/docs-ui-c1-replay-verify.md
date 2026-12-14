---
type: docs
title: 真实 C1 材料复验新 UI 的候选差异与台账显示
---
背景：UI 交接的未完成第 1 条是「在获准真实 C1 工单上复验候选差异、逐 AC 原件与最终工作流决定」。当前真实状态目录已没有 `goals.json` 与 `workflow/`，G-000002 与候选只存在于 `verification/c1-retest-2026-12-11/` 的归档原件里，原 Run 结果目录也已清理，无法直接对活状态复验。

修改点：把归档的真实台账（`final-goal-open.json`、`current-ledger.json`、`first-real-candidate.json`）装进隔离状态目录 `/tmp/dsh-c1-replay/state`（fixture 骨架 + 真实数据），用独立 `DSH_HOME` 起实例复核新 UI；未改动真实状态目录，也没有候选确认等写操作。回放时清空未随归档保存的 `recordRefs`，让台账可读但逐 AC 结论保持「未验证 / 没有验证记录」的保守显示。

验证：真实 G-000002 台账显示 5 条 `AC-C1DELIVERY-01..05` 与真实标题、模板 `change` v3、节点 delivery/gates/testing、终点 `pr-ready`、候选 `cand_4d835131806e0392`、计数「AC 通过 5、例外 0」；点「审阅候选差异」打开真实改动（2 个文件 · +17 −1，候选 `cand_7cc67ee1433a0ab9` · `90d4b34cc0`，基线 `9dde5432`，内容为 `docs/delivery.md` 与 changelog 的真实修改）；真实工单 `tkt_8bf445bf938d4ea4` 抽屉显示闸门 `c1-delivery-ac` 未通过（退出码 1）、精确候选 `e8ce7f5` 修订 2 与 `local` 确认时间。台账原件缺失时显示「验证台账待恢复」，不冒充通过。证据在 `verification/c1-replay-2026-12-14/`（gitignore）。
