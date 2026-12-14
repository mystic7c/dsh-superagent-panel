---
type: feat
title: 无人值守到合并：worker 瞬态失败自动续跑，检查全绿后自动合并 PR
---
背景：执行器此前只能自动走到 `pr-ready`。worker 超时/崩溃一律落 `failed`，要人点重跑；`pr-ready` 即使检查全绿也
要求人工合并，而且人工先合并的 PR 会被判成「只认开放中的 PR」一直等。一条工单无法从目标自己走到合入 `develop`。

修改点：`lib/live/executor.js` 把 `timeout`/`worker_failed` 判为可重试（`executor.autoRetry` 开关、`autoRetryMax`
预算），失败时在工单上记 `autoRetry` 并保留 worktree；重跑以 `resumeFrom` 续同一 worker 会话，显式人工重跑清空预算。
`lib/live/engine.js` 的 `autoExecute` 透传 `resumeFrom`，新增 `retryTick`：每 15s 扫描可重试工单、派发即消耗预算、
用尽落 `failed`，派发重入由 `retryPending` 挡住。`lib/live/github.js` 的 `request` 支持写方法，新增
`mergePullRequest`（PUT 带 `sha`，head 变了就拒绝）。`lib/live/workflow-run.js` 的 `pr-ready` 遇 `merged` PR 直接
收口，`executor.allowMerge` 全开时在检查全绿后合并刚核对过的 head，失败退回外部等待不伪造端点。
`lib/live/config.js` 与 `lib/live/live-json.js` 增加 `executor.autoRetry`（默认 false）与 `executor.autoRetryMax`
（默认 2，0–6）。另外 GitHub 仓库此前用 GitLab 客户端开 MR：`PRIVATE-TOKEN` 打到 api.github.com 未鉴权，
真实实测里 push 成功后卡在 GitHub 限流。`lib/live/github.js` 新增 `createPullRequest`（POST，422「已存在」可被
既有 adopt 逻辑接住），`lib/live/executor.js` 新增 `mergeRequestClientOf` 按宿主选择客户端，两处开 MR 的站点都走它。原先没有工作流节点的普通工单
（面板自开发就是这种）在 `mr-open` 只能等人点合并，自动验证循环永远收不了尾：`verifyTicket` 的 GitHub 分支现在在
`executor.allowMerge` 打开时，用 `mergePullRequest` 合并它核对过的那一个 commit（head 动了记 `autoMerge.state=stale`
不再动它；分支保护未过则记 `autoMerge.state=failed` 下一个 tick 重试），合并成功直接落 `merged`。合并前必须
先确认该提交的 CI：没有配置必需检查清单时，GitHub 报回来的每个检查都是 requirement，**没有检查结果也算没把握**，
记 `autoMerge.state=pending` 等人/等 CI，绝不抢在检查前面合并（`lib/live/ci.js` 新增 `allReportedChecksPass`）。
被人关掉没合并的 PR 记 `autoMerge.state=blocked`（reason `policy`），工单落 `closed`，不再无声等待。合并返回冲突时记
`autoMerge.state=failed` 且 `reason=conflict`，面板走冲突修复路径而不是把 405 当瞬时错误重试。

验证：`node --test lib/live/*.test.js` 1849/1849 pass（本轮新增 13 例；新增覆盖：超时→可重试且工单回 `ready`、预算用尽→`failed`、retryTick 续跑与派发重入、合并成功/合并失败/PR 已合并三种收口、GitHub 仓库发布时经 GitHub API 开 PR、createPullRequest 的请求形态、allowMerge 下普通 GitHub 工单在验证时合并、分支保护拒绝时留 mr-open、CI 未绿时不合并、PR 被关记 blocked、合并冲突记 conflict、repairTick 预算与派发重入、冲突工单停车为 merge-blocked）；`node --check index.js`、`node scripts/build-client.mjs --check`（32 modules 最新）、`node scripts/check-keys.mjs`（1456/581/2080）、`npm run types`、`npm run check:js`、`node scripts/render-check.mjs`（exit 0，唯一 SKIPPED 为改动前基线即有的 UAT 跳过）均通过。冲突自动修复：GitHub 自动合并遇 405 冲突时工单落 `merge-blocked`（与 GitLab 同口径），`repairTick` 每 15s 把冲突工单
交给现有合并修复流程（rebase → 冲突则在新基线上重建 worker → force-push），每条工单最多自动修 2 次（`AUTO_REPAIR_LIMIT`），
修完由验证循环重新合并；目标工作流的 `pr-ready` 冲突同样记账并停到 `merge-blocked`。GitHub 仓库的令牌复用仓库卡片同一入口
（`gitlab.tokenFile` → `repoTokens[repo.id]`），文档已改成「仓库令牌（GitLab/GitHub 通用）」。

真实实测（独立 profile + 独立 state）：执行器自建 PR #179、CI 未绿时 `autoMerge` 停在 `pending`、全绿后自动合并进 develop；
worker 崩溃自动重试（首次 `worker_failed` → `autoRetry.attempts=1` → 第二次成功）后经 PR #182 自动合入 develop。实测期间临时写进
`docs/handoff.md`/`docs/quickstart.md` 的记录行已在本分支清理。冲突自动修复同样过了真机：独立临时仓库并发两张工单改同一文件，
A 先经 PR #1 自动合入 develop；B 的 PR #2 触发 GitHub 405 冲突 → 工单落 `merge-blocked`、`autoRepair.attempts=1`，
15s 内修复轮次把 B 分支重做到 A 的合并提交 6a2e5fb 之上（分支头 df49b17）force-push，随后自动合入（merge 提交 51f9e00）。
