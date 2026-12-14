---
type: docs
title: UI-05 设计归档补同步（动效实现、状态与读取健康、台账保守显示）
---
背景：UI-05 要求「更新 `DESIGN.md` 与生成 sidecar」，但 `DESIGN.md` 的动效一节还停在此前的 650ms 单次过渡，也没有 UI-03 新增的页头元信息（最后活动 / 读取于 / 状态已更新）、读取失败状态和验证台账原件缺失时的保守显示；`.impeccable/design.json` 只有 9 个组件，与实现不一致。

修改点：`DESIGN.md` 的 Task movement 改成实际实现——单卡走 650ms `cubic-bezier(.16,1,.3,1)` FLIP/WAAPI，多卡同时换组整组 160ms 原地淡入、不用飞行副本（结构性避免互相遮挡），替换点写明在 `useBoardMotion` 的多卡分支；Goal workspace 一节补页头元信息与读取失败行为、验证台账「未验证 / 没有验证记录」和「验证台账待恢复」的保守显示。`.impeccable/design.json` 新增 `Status tag (updated)` 与 `Read failed status` 两个组件及对应 html/css，补一条页头元信息规则，更新 `generatedAt`。

验证：`node scripts/check-docs.mjs` 通过（110 碎片）；`node scripts/build-client.mjs --check` 确认产物未变（本轮无客户端源码改动）；成员页「现在在干什么 / 参与目标」与点击回驾驶舱由 `scripts/render-check.mjs` 的成员夹具断言覆盖，本轮只核对归档、不改行为。真实浏览器动效与读取失败证据沿用 `verification/ui-ux-2026-12-14/`。
