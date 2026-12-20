---
type: fix
title: 整合候选独立复验全范围覆盖、失败证据持久化与交付前重核
---
背景：UC-CANDIDATE-INTEGRATION 的多子候选整合独立复验此前未覆盖全部契约 AC、独立复核与工程/方法闸门，默认复验器失败时不落盘证据；交付守卫在放行前未重核子候选有效性与漂移，且交付对象缺失候选时放行；客户端缺少发起整合入口，冲突审计的 paths 字段展示不完整。

修改点：`lib/live/goals.js` 的默认整合复验器在全新验证现场执行仓库 gates、方法门禁、`workflow.fullVerify` 全 AC 覆盖（逐 AC 结果校验、人工 AC 需绑定当前整合候选的通过记录）与绑定当前整合候选的独立复核，所有检查（含失败）写入证据工件并在检查缺少引用时补写失败工件；`integrationDrift` 增加候选父提交/摘要与子候选摘要重算；`integrationDeliveryHold` 改为异步并在交付前重核当前候选绑定、子候选有效性、候选与子候选树/摘要漂移，缺候选不再放行；`engine.deliveryHold` 对通过自身复验的当前整合候选放行，未改变单候选语义。客户端 `client/src/cockpit.js` 增加选择子候选发起整合入口与冲突 `paths` 展示，并同步重建 `client/index.js`；新增中英文原因码与 UI 文案；`docs/pages.md` 更新为实际 `intcand_<16位>` 标识与完整行为。

验证：`node --test lib/live/candidate-integration.test.js` 7/7 通过（新增 AC-01 缺候选/重复子候选拒绝、AC-02 默认复验器全范围通过/失败证据持久化/交付前子候选失效与漂移重核）；`node scripts/build-client.mjs`、`node scripts/check-keys.mjs` 通过。
