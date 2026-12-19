---
type: feat
title: 待办按阻塞影响与等待时长排序，支持单项置顶与合并提醒
---
背景：待办板原先只按目标分组展示，缺少确定性的注意力优先级、人工置顶入口；多条待决定事项只能逐条通知，容易刷屏且提醒已读/关闭与决定授权边界不清。

修改点：Host 为目标/inbox 待办投影补充稳定 `impact` 与 `since`（保留旧投影回退与 `needsHuman` 判定），新增独立原子台账 `lib/live/attention-pins.js` 与 `POST engine/attention/pin` 幂等置顶接口；`lib/live/notify.js`/`lib/live/outbox.js` 按决定聚合提醒、逐决定保留来源状态与原路径、以批次/决定键幂等去重，新增只改提醒态的 `POST engine/notification/:id/read|close`。客户端 `buildAttentionGroups` 按置顶 → 阻塞影响 → 等待时长 → 稳定键码点序排序，拆分待办行打开按钮与置顶兄弟按钮（`aria-pressed`、焦点可见），展示排序依据、影响层级与合并提醒卡片，补齐中英文词条与窄屏/长文本样式；同步更新 `docs/pages.md`、`scripts/render-check.mjs` 并重建 `client/index.js`。

验证：`node --test lib/store.test.js lib/live/*.test.js` 2479/2479 通过（新增 `lib/live/attention-priority.test.js` 5 项及 goals-attention/inbox 断言）；`node scripts/render-check.mjs` 883 项通过 1 项跳过（含 AC-ATTENTION-PRIORITY 排序依据、置顶 API 重排、无障碍、合并提醒只读与中英文断言）；`node scripts/check-keys.mjs`、`node --check index.js`、`node scripts/build-client.mjs --check`、`npm run check:js` 通过。
