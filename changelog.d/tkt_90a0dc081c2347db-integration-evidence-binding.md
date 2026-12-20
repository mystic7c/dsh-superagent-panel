---
type: fix
title: 整合候选验证证据绑定冻结候选与权威工单来源并防伪子候选
---
背景：G-000087 第 8 轮复核发现生产 gate/fullVerify/autonomous 验证记录缺少 `candidate` 身份与 `ticketId`/`source` 来源，`eligibleChildren` 依赖 `record.candidate` 导致真实目标无可选子候选，`_integrationChildCheck` 退化为按 target commit 匹配且信任调用方传入的来源，被替代子候选可通过伪造或省略 source 通过校验；相关测试只使用人工记录，且 `lib/live/i18n-engine-status.test.js` 清理临时目录偶发 `ENOTEMPTY`。

修改点：
- `lib/live/verification.js`：新增候选身份/权威工单来源的归一化、校验与解析 helper；`validateVerification` 支持 `requireBinding`，绑定记录必须携带完整 `candidate`（id/commit/tree/digest/baseSha）、`ticketId`、`source={kind:'ticket',id,ticketId,goalId}` 且 `target===candidate.commit`；部分/非法字段拒绝，三项全缺的旧记录仅保留 AC 求值兼容（`legacy-unbound`）；`normalizeVerification` 保留绑定字段并纳入整条记录摘要。
- `lib/live/gate-evidence.js`、`lib/live/workflow-run.js`：`recordGateAcEvidence`、`fullVerify`、`autoVerifyAcs` 只从权威冻结候选与工单台账派生身份/来源（忽略入参），候选与节点/工单/契约目标不一致或工单缺失即失败且 0 写入；全部记录校验通过后经 `WorkflowStore.appendRecords` 单次原子批量追加。
- `lib/live/workflow-store.js`：新增 `exclusive` 排他事务（锁内重读台账、嵌套写复用同一锁）与 `appendRecords` 原子批量追加（同 id 幂等/异内容 409，写失败删除本批文件并恢复索引/状态）。
- `lib/live/goals.js`、`lib/live/candidate-integration.js`：`integrationViewOf` 的 `eligibleChildren` 只从落盘 bound 记录构造并复制来源，`_integrationChildCheck` 校验落盘 candidate 身份、请求来源一致性、权威工单存在/目标归属、被替代/撤销、全部 AC 最新通过、git 树/候选摘要/候选 id 漂移；`createIntegrationCandidate` 在排他事务内复检并原子提交候选与拒绝审计；新增 `childBindingDrift`。
- 测试改用真实验证记录生产者并补反例（新增 `lib/live/integration-evidence.test.js`），更新既有集成/工作流/闸门/autonomous/executor 夹具；`lib/live/i18n-engine-status.test.js` 在加载前替换后台入口为同步桩、跟踪 `ensureClient` 并在删除临时目录前停止全部引擎与等待在途任务。
- `docs/pages.md` 补绑定与防伪说明；不改客户端、不升 `package.json` 版本、不改 `CHANGELOG.md`。

验证：`node --test lib/live/integration-evidence.test.js`（新测试在 HEAD 生产代码上 Red 失败，实现后通过）；`node --test lib/live/i18n-engine-status.test.js` 连续 30 次通过；`node --test lib/live/*.test.js` 2575/2575 通过；`node --test scripts/release.test.mjs` 12/12 通过；`node --check index.js`、`build-client.mjs --check`、`check-keys.mjs`、`npm run types`、`npm run check:js`、`render-check.mjs`、`check-method.mjs` 均通过（render-check 另有 1 项既有 SKIPPED）。
