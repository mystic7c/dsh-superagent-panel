---
type: fix
title: 修复历史通知重复推送：去重事实与 500 条投递台账解耦并补运营清理入口（UC-FIX-NOTIFY-DEDUPE）
---
背景：修复 `docs/specs/use-cases/fix-notify-dedupe.md`（UC-FIX-NOTIFY-DEDUPE）。`notify.json` 的 `items` 台账按 500 条裁剪，而 `deriveNotifyEvents` 每拍从 `baselineAt` 全量重新派生并用 `items` 判重；超过 500 条历史事件后最早的 key 被裁掉，下一拍重新入队并滚动重推。同时缺少运营批量清理 pending 历史通知的入口。

修改点：
- `lib/live/outbox.js`：`notify.json` 新增持久 `seenKeys`（去重事实，独立于 500 条展示/投递台账，裁剪只动 `items`）与 `dedupeMigrated` 持久标记；`enqueue`/`seed` 以 `seenKeys ∪ items` 判重并同步写入；旧文件迁移在同一原子保存中完成全量派生 key 吸收，避免崩溃重启后半迁移状态重推；新增 `clearPending` 只把 `pending` 置 `dropped`（附原因/操作者/时间）、先写 `notify.json.bak-*` 备份并记录 `lastClear`，幂等且不动 `sent`/`failed`/`unknown`/`sending`/`seeded`。
- `lib/live/engine.js`：`pumpNotifications` 无 `baselineAt` 时仅 seed 不发送；有 `baselineAt` 且未迁移时先 `absorbSeen` 吸收历史 key 再入队；新增 `clearPendingNotifications`；`notifyView`/状态暴露 `lastClear`。
- `index.js`：新增 `POST engine/notifications/clear-pending`，校验 `reason`/`ids`，操作者取鉴权 peer，返回清理数量、备份与计数；新增中英文错误文案。
- `client/src/settings.js`、`client/src/live-model.js`、`client/src/i18n.js`、`client/index.js`：通知设置区新增「清理待发历史通知」入口（数量确认、取消、禁用/空态、加载态、成功/失败状态，`role="status"`/`role="alert"`），中英文文案齐备；重建 `client/index.js`。
- 测试与文档：`lib/live/outbox.test.js`、`lib/live/engine-notify.test.js`、`lib/live/notify.test.js`、`lib/live/api.test.js` 覆盖 >500 事件多拍 pump 幂等、first-enable seed 只 seed 不发送、legacy 崩溃迁移、清理幂等与备份/sent-failed 保留、路由校验与鉴权；`scripts/render-check.mjs` 覆盖面板清理确认/取消/失败/成功与禁用空态。

验证：`node --check index.js`；`node scripts/build-client.mjs --check`（34 modules，1505135 bytes）；`node scripts/check-keys.mjs`（2016 literal keys、693 Host reason codes）；`npm run types`；`npm run check:js`；`node --test lib/store.test.js lib/live/*.test.js`（2153/2153 通过）；`node --test scripts/release.test.mjs`（12/12 通过）；`node scripts/render-check.mjs`（750 通过、1 skip）；`node scripts/check-docs.mjs`；`node scripts/check-method.mjs`；`proto:parity`/`proto:coverage`/`proto:values`/`check:states`/`check:routes`。
