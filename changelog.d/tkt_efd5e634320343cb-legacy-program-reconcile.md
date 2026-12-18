---
type: fix
title: 旧兼容路径程序槽位人工核对入口
---
背景：旧 HTTP 写代理白名单与旧兼容运行时缺少 `workflow.reconcile-program`，停在 `workflow.program-reconcile` 的旧工作流目标无法人工核对 `unknown` 程序槽位；内嵌路径已有核对动作与不可变决定记录，需要让旧兼容路径复用同一套槽位约束并补齐授权、幂等与重启语义。

修改点：`lib/live/workflow-store.js` 抽取并导出共享纯约束 `reconcileProgramSlotInState`，`WorkflowStore.reconcileProgramSlot` 委托之且行为/文案不变（仅 `unknown` 程序槽位可核对，`consumed` 确认外部动作已发生、`released` 可重新武装并清除核对标记，节点回 `pending`、台账 `waiting` 回 `active`，快照过期/`reserved`/非程序槽位/重复决定拒绝）。`lib/orchestration/legacy-runtime.js` 白名单新增 `workflow.reconcile-program`，校验 `slotId`/`outcome`/`reason`/`expectedRevision`/`expectedTarget`/`requestId` 与目标、台账、契约、槽位归属节点，写不可变决定记录 `program-slot-reconcile`（结论、原因、服务端操作者、槽位快照、契约修订/目标）与 `recordRefs` 索引并原子落盘；`requestId` 同内容幂等并修复缺失索引、异内容/记录或索引损坏 409，记录先行写入后崩溃可凭同请求恢复一次，返回完整回执；操作者由选项注入，请求体 `actor` 被忽略，直连兼容代理/CLI 回退 `local-operator`。`lib/orchestration/legacy-http.js` 透传新动作与操作者；`index.js` 从鉴权 `peer.id` 生成服务端操作者，保持原授权先于代理且不放宽其他旧动作。`lib/live/legacy-http-write.test.js` 新增旧 HTTP 写代理核对成功/幂等/冲突/索引修复/重启/守卫/consumed 禁止重预留与插件路由授权/peer 操作者覆盖测试；`lib/live/shared-constraints.test.js` 新增纯约束与内嵌/旧兼容双模式 released 重武装完成、consumed 阻塞、重启、崩溃恢复与并发互斥回归；`docs/ac-orch-progress.md` 更新 A0-A 进展与剩余缺口。

验证：`node --test lib/live/*.test.js` 2327/2327 通过；`node --test scripts/release.test.mjs` 12/12 通过；`node scripts/render-check.mjs` 792 项通过（另跳过 1 项 UAT 归属夹具）；`node --check index.js`、`node scripts/build-client.mjs --check`、`node scripts/check-keys.mjs`、`npm run types`、`npm run check:js`、`node scripts/check-method.mjs`、`node scripts/check-docs.mjs` 通过。不升 `package.json` 版本、不改 `CHANGELOG.md`。
