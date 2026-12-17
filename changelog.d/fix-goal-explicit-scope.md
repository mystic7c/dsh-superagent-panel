---
type: fix
title: 新建目标不再把空范围静默当成整仓
---
背景：群里发「目标：<一句话>」不带 UC/AC 编号时，`goalDraft` 会把空 scope 当成整张 AC 表，确认卡列出全部 AC 并报整表人工 AC 数；有 433 条 AC 的仓库因此要求人工确认 159 条，远远超出目标本意。

修改点：
- `lib/live/engine.js`：`goalDraft` 在仓库有可解析 AC 表且 scope 为空时删掉刚写入的 pending 草案并返回 400（`engine.goal-scope-required`）；没有 AC 表的仓库仍可留空自举。群命令 `目标：` 捕获该错误并回复「目标草案没生成：…」，不再抛出。「开」的挂起草案不会被无效草案占用。
- 新能力不在现有 UC 表里时走显式交付型：群命令新增 `交付目标：<一句话>` / `交付型目标：…`，面板选「交付型」并留空范围。`deliveryNoScope` 不冻结局里已有的 UC/AC（`acs=[]`、`specs.acCount=0`），也不挂 workflowRef、不输出人工 AC 清单；确认卡与卡片改写「交付型：不逐条核对 AC，按合并与部署验收」，「开」的回复也说交付型验收口径。
- `goalDraft.report` 新增 `scopedManualCount`（范围内人工 AC 数）；群确认卡与面板草案报告改用它，整表 `manualCount` 保留为合格线材料。
- `client/src/cockpit.js`、`client/src/i18n.js`：更新新建目标的范围提示与范围内人工 AC 文案；补齐 Host reason code 的中英文。
- 测试：`engine-goals.test.js` 新增空范围被拒、交付型留空范围（含 workflow 仓）不产生 AC 合同、无规格仓库仍可自举、范围内人工 AC 计数测试；`goals.test.js` 更新交付型文案与显式 UC 范围的交付目标测试；`render-check.mjs` 新增交付型提示与确认卡断言。

验证：Host 2185/2185；release.test 12/12；render-check 774 项中 773 通过、1 现有跳过；check-keys、types、check:js、build-client --check、check-method 通过。
