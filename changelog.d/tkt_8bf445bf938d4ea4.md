---
type: docs
title: 交付状态说明：真实 PR、精确 head 与必需检查
---

## GitHub 交付状态说明（首轮）

- 根因：原说明把推送输出的 PR 链接直接作为 `mr-open` 依据，未区分创建入口、真实 PR、交付版本和 CI 就绪条件。
- 修改：仅在 `docs/delivery.md` 的「面板侧的工单状态」落实 AC-C1DELIVERY-01–03，说明真实 PR 身份与分支核对、实际 head SHA 与交付提交完全一致，以及精确 head 上 Node 22、Node 24 必需检查通过后才可判定 `pr-ready`；保留人工评审与验收。
- 验证：定向静态检查 AC 01–03 文义、指定用词和两文件修改范围；`git diff --check` 通过。整仓闸门由执行器运行，未验证真实 PR 或远端 CI。
- 待办：AC-C1DELIVERY-04 由操作者审阅首个冻结候选后补齐，保留已实现内容，再重新冻结和验证；独立复核及 AC-C1DELIVERY-05 人工验收尚未完成。
