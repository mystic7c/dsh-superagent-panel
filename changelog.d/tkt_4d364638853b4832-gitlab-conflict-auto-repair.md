---
type: fix
title: GitLab 合并冲突自动进入 merge-repair 自动修复
---
背景：`lib/live/engine.js` 的 `repairTick()` 只挑 `autoMerge.state === 'failed' && reason === 'conflict'` 的工单，这是
GitHub 合并 API 冲突路径写入的状态；GitLab 自动合并（`verifyMode: 'web-uat'`）走 `mergeBlockerOf` / `autoMergeRecord`，
冲突记录为 `state: 'blocked', reason: 'conflict'`，导致 GitLab 仓库（如 ml-ebs）合并冲突时不进自动修复，只能人工点「修复」。

修改点：`lib/live/engine.js` 的 `repairTick()` 过滤条件接受 `autoMerge.state` 为 `failed` 或 `blocked` 且
`autoMerge.reason === 'conflict'` 的 `merge-blocked` 工单，其余守卫（`AUTO_REPAIR_LIMIT=2`、`repairPending`、`stop`、
`paused`/`allowMerge`、非冲突原因不触发）保持不变；`lib/live/engine.test.js` 补充 GitLab `blocked/conflict` 派发与
`blocked` 非冲突不派发、预算/停止/暂停守护用例。

验证：`node --test lib/live/engine.test.js`、`node --test lib/live/*.test.js` 全绿（见执行器闸门）。

同时修复：`scripts/isolated-verify.mjs` 在调用 Host `/superagent/api/engine/config` 前，用启动 URL 的 token 换取
Host 下发的 `dsh-auth-*` 会话 cookie 并随请求带上，避免隔离闸门在新版 DSH Web 鉴权下被 401 拦下。
