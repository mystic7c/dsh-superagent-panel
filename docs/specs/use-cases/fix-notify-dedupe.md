# 使用问题修复：通知去重与保留解耦（历史通知重复推送）

## 背景

2026-12-17 发现 Octo 群收到历史工单重复通知：`outbox.js` 的 `items` 台账按 MAX_ITEMS=500 裁剪，而 `notify.js` 的 `deriveNotifyEvents` 每次从 `baselineAt` 重新派生全部历史事件（实测 546 条以上）；被裁剪掉的 key 不再在台账里，下一次 pump 又把它当作新事件 enqueue 并发送，随后裁剪丢掉别的 key，形成滚动循环。本规格要求先按当前代码复现该问题，再修复去重/保留机制并补回归测试与安全清理入口。

## UC-FIX-NOTIFY-DEDUPE 通知去重与台账保留解耦

| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |
| --- | --- | --- | --- | --- | --- |
| AC-FIX-NOTIFY-DEDUPE-01 | 派生事件去重不受台账裁剪影响 | baselineAt 之后派生出超过 500 条事件，或 pump 多次运行且台账发生裁剪 | 将事件 key 的去重事实与 500 条展示/投递台账解耦（如独立的持久 key 集合/水位/压缩索引，或基于每工单最后已通知状态增量派生），保证同一 key 在基线之后只会入队一次；裁剪展示台账不再遗忘去重事实 | 同一派生事件重复 pump 不会再次入队或发送；台账裁剪后历史事件不重推；既有 first-enable seed 与 baselineAt 语义保持；新增单测覆盖 >500 事件与多拍幂等 | 契约 |
| AC-FIX-NOTIFY-DEDUPE-02 | 复现与回归测试 | 构造超过 500 条可派生历史事件，连续调用 pumpNotifications 多次并触发裁剪 | 增加回归测试：首次 pump 后再次 pump enqueue 为 0、send 为 0；已发送/已丢弃/历史 key 在裁剪后仍保持去重；种子基线只 seed 不发送 | 新增测试在修复前可复现重复入队/重复发送、修复后通过；既有 notify/outbox 测试全部通过 | 单测 |
| AC-FIX-NOTIFY-DEDUPE-03 | 运营清理入口 | 存量状态已堆积大量历史 pending 通知 | 提供运营可用的清理入口（API 动作，并在面板「通知」区提供对应操作），可把待发历史通知批量标记为 dropped 并保留可追溯原因与备份；重复调用幂等 | 清理后 pending 不再发送；清单独占审计/备份可查；接口与单测覆盖；不误删 sent 历史与失败可重发语义 | 契约 |
| AC-FIX-NOTIFY-DEDUPE-04 | 回归与文档 | 完成上述改动后 | 补 changelog.d 碎片说明背景、修改点与验证数字；重建 client/index.js（如涉及）；运行完整检查 | 既有 notify/outbox/engine 测试通过；新增测试通过；`node --test lib/live/*.test.js`、`node scripts/check-keys.mjs`、`node scripts/build-client.mjs --check`、`node scripts/render-check.mjs`、`node scripts/gates.mjs` 通过；不升版本、不改 CHANGELOG | 单测 |
