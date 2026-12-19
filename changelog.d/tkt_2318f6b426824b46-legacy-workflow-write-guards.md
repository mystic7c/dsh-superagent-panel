---
type: fix
title: 旧 HTTP 工作流签收与验证导入补齐类型、规格漂移与跨请求复用守卫
---
背景：旧 HTTP 兼容入口的 `workflow.accept` 与 `workflow.validation.import` 已具备受控写代理，但仍有三个边界缺口：`expectedRevision` 接受数组等非标量值经 `Number()` 强制转换后可能误签收；验证导入未校验运行副本 `specDrift` 与 `goal.specs.digest` 相对契约规格摘要的漂移；跨 `requestId` 复用同 ID 同内容记录时新批次元数据未记录原件的实际请求归属，导致后续重放被误判为批次原件不符。

修改点：`lib/orchestration/legacy-runtime.js` 的 `workflow.accept` 仅接受数字或非空数字字符串作为 `expectedRevision`，拒绝数组、对象、布尔等类型；`workflow.validation.import` 在整批校验前拒绝 `ledger.specDrift` 或 `goal.specs.digest` 与契约 `specDigest` 不符的过期请求（409，零写入）。`lib/orchestration/legacy-records.js` 的 `recordBatches` 对正常归属本请求的成员保持 `{index,id,digest}` 形状，对复用自其他请求或无请求标记的同 ID 同内容原件额外记录 `originRequestId`/`originRequestIndex`，供重放时核对原件真实归属与固定摘要。`lib/live/legacy-http-write.test.js` 新增 3 项回归覆盖类型守卫、规格漂移与跨请求同 ID 复用/混合批次重放。不升 `package.json` 版本、不改 `CHANGELOG.md`、不改客户端与内嵌行为。

验证：`node --test lib/live/legacy-http-write.test.js` 28/28 通过（新增 3 项先红后绿）；全量 Host 套件、发布工具、渲染检查与完整 gates 结果见交付报告。docs/ac-orch-progress.md、docs/handoff.md、docs/plans/a0/storage-slice.md 同步记录本次加固。
