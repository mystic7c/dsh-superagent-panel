---
type: fix
title: 旧 HTTP 验证导入按显式批次元数据拒绝缺件或损坏成员重放
---
背景：`workflow.validation.import` 对同一 `requestId` 的重放原先只从可读原件重建批次集合；当批次中某条原件缺失、不可解析，重放缩短批次时会按剩余可读原件误判为完整批次并返回 200，未做到损坏/缺件 409 且零写入。

修改点：`lib/orchestration/legacy-records.js` 新增 `legacyRecordBatchOf`/`legacyRecordBatchEntry`/`indexLegacyRecordBatch`，在台账 `state.json` 的 `recordBatches` 显式保存每个请求批次的成员数、顺序、ID 与固定摘要；`lib/orchestration/legacy-runtime.js` 的 `workflow.validation.import` 先扫描记录完整性并拒绝任何非孤儿可修复的缺失、不可读、索引不符或批次元数据不合法，再逐条重读批次成员原件校验 `requestId`/`requestIndex`/摘要/索引一致（缺失或不可解析均 409 `KERNEL_LEGACY_RECORD_CORRUPT` 零写入），最后才比对请求批次的条数与内容（缩短/扩展/内容变化 409 `KERNEL_LEGACY_RECORD_CONFLICT` 零写入）；成功导入或显式孤儿修复后原子写入批次元数据，完整同内容重放保持状态与原件字节/时间不变。`workflow.accept` 语义、插件路由鉴权、客户端、版本号与 `CHANGELOG.md` 均未改。

验证：`lib/live/legacy-http-write.test.js` 新增“完整导入→删除或损坏成员原件→原批/缩短批重放”回归（含删除原件与索引、篡改批次元数据场景），25 项全部通过；`node --test lib/live/legacy-http-write.test.js` 25/25、`node --test lib/store.test.js lib/live/*.test.js` Host 2375/2375 通过。
