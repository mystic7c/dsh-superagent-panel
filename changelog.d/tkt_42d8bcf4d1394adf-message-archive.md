---
type: feat
title: 协同长消息原文归档分页回读，缺件或摘要不符的原件拒绝作为通过证据
---
背景：协同消息此前在写入前按 4000 字符截断，列表投影无法区分摘要与完整原文，也没有按需取回原文的入口；证据与结论引用原件在缺失、不可读、大小或摘要不符时缺少统一原因码，签收与结论接受可能把不完整原件当作通过依据。

修改点：`lib/live/coordination.js` 的 `addMessage` 完整持久保存原文与 `bodyMeta`/`bodyRef`，`_visible` 仅投递有界 `bodyPreview` 与 `truncated`/`bodyStatus` 标记，旧消息标记 `legacy-unverified`；新增只读 `messagePage` 按游标分页（字符与字节双上限、UTF-8 安全切分、重启可读、篡改/缺页报错），`backfillMessages` 增加游标与有界分页；`decideConclusion` 在证据未通过时追加拒绝历史并保留评估快照。`lib/live/evidence-claims.js` 新增 `inspectBinding`，区分 `evidence.missing/unreadable/size-mismatch/digest-mismatch/truncated/unbound/stale` 并阻断共识通过；`lib/live/goals.js`、`lib/live/verification.js`、`lib/live/acceptance-signature.js` 在验证投影与签收中统一核对原件存在性、可读性、大小与 sha256，异常时返回 `evidenceProblems`/稳定原因码并 409 拒绝签收；`lib/live/engine.js` 接入 `message.page`；`client/src/coordination.js` 与 `client/src/i18n.js` 增加截断标记、查看原文分页弹层、加载/错误重试/末尾状态、旧消息不可回读提示、拒绝原因与历史展示及中英词条，重建 `client/index.js`；文档补充 `docs/pages.md`。

验证：新增 `lib/live/message-archive.test.js` 覆盖长消息完整持久化与投影截断、游标分页顺序/大小上限/重启回读/篡改报错、结论拒绝历史追加、证据缺件/不可读/大小不符/摘要不符拒绝通过及签收拒绝；更新 `lib/live/api.test.js`、`lib/live/coordination.test.js` 投影断言与渲染回归断言；`node --check index.js`、`node scripts/build-client.mjs --check`、`node scripts/check-keys.mjs`、`npm run check:js`、`npm run types`、`node scripts/check-method.mjs`、`node --test lib/store.test.js lib/live/*.test.js`、`node --test scripts/release.test.mjs`、`node scripts/render-check.mjs` 均通过。
