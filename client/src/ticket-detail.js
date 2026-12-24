import { Icon, executorSessionId, parseStructuredReport, safeHttpUrl, scrollPanelTo, shortId, structuredSummaryText } from "./util.js"
import { errorText, fullTime, localized, reasonLabel, timeLocale, when } from "./i18n.js"
import { Button, CopyButton, InfoTip, Input, Menu, Modal, SegmentedControl, Select, StatusIcon, Switch, Tag } from "./controls.js"
import { same, stay, useAction, usePanel, usePanelData } from "./api.js"
import { ConfirmButton, EmptyState, ErrorState, ExternalLink, Folded, Hint, KeyValues, MarkdownLite, PageHead, Section, Skeleton, When } from "./widgets.js"
import { PAGE_TEXT, pt } from "./localtext.js"
import { HandoffPackageView } from "./handoff-package.js"
import { BridgeView } from "./bridge.js"
import { routeLabel } from "./router.js"
import { useLiveResource } from "./live-model.js"
import { MergeRequestCard, RunSessionLink, TicketRow, TicketStatusTag, publishableStatusOf, UatCard, autoSkipReasonText, automationSummaryText, codedFailure, failureKnown, failureLabel, latestGatesOf, latestRunFor, liveShortId, liveText, panelDefaultRepo, panelRepos, executorOn, runStopLabel, runTriggerLabel, runView, sortRunsNewestFirst, ticketAcceptanceOf, ticketStatus } from "./live-ui.js"
import { ThreadRuleRows } from "./thread-detail.js"
import { React, h, useCallback, useEffect, useRef, useState } from "./react.js"

Object.assign(PAGE_TEXT, {
  'ticket.goalTitle': ['所属目标', 'Goal'],
  'report.structured': ['结构化报告', 'Structured report'],
  'report.raw': ['查看原始数据', 'View raw data'],
  'report.copyRaw': ['复制原始 JSON', 'Copy raw JSON'],
  'report.scope': ['本次范围', 'Scope'],
  'report.summary': ['摘要', 'Summary'],
  'report.objective': ['目标', 'Objective'],
  'report.conclusion': ['结论', 'Conclusion'],
  'report.acIds': ['关联验收标准', 'Acceptance criteria'],
  'report.flows': ['流程', 'Flows'],
  'report.states': ['状态', 'States'],
  'report.copy': ['文案', 'Copy'],
  'report.accessibility': ['无障碍', 'Accessibility'],
  'report.changedFiles': ['改动文件', 'Changed files'],
  'report.verification': ['验证', 'Verification'],
  'report.risks': ['风险 / 发现', 'Risks / findings'],
  'report.nextAction': ['下一步', 'Next action'],
  'report.other': ['其他字段', 'Other fields'],
  // §13.1: a run says which bot ran it, who chose it and what the choice was based on.
  'detail.botLabel': ['Bot', 'Bot'],
  'detail.dismissDefaultReason': ['手动忽略', 'Manually dismissed'],
  'detail.botAdhoc': ['现拉（{id}）', 'Synthesised ({id})'],
  'detail.botSource.explicit-ticket': ['1 显式 · 工单手动指定', '1 explicit · picked on the Ticket'],
  'detail.botSource.explicit-text': ['1 显式 · 工单正文点名', '1 explicit · named in the Ticket text'],
  'detail.botSource.explicit-repo': ['1 显式 · 仓库指定', '1 explicit · named by the repository'],
  'detail.botSource.pick': ['2 挑选 · 决策模型', '2 pick · judge model'],
  'detail.botSource.default': ['3 默认 · executor.bot', '3 default · executor.bot'],
  'detail.botDegraded.pick-unavailable': ['决策模型不可用，已回退默认 Bot', 'Judge unavailable; fell back to the default bot'],
  'detail.botDegraded.pick-failed': ['模型调用失败，已回退默认 Bot', 'Judge call failed; fell back to the default bot'],
  'detail.botDegraded.pick-invalid': ['模型选了候选之外的 Bot，已回退默认 Bot', 'Judge picked a bot outside the candidates; fell back'],
  'detail.botDegraded.pick-none': ['模型认为都不合适，已回退默认 Bot', 'Judge found none suitable; fell back to the default bot'],
  'detail.botDegraded.no-candidate': ['没有后端可用的 Bot，已回退默认 Bot', 'No bot had an available backend; fell back to the default bot'],
  'detail.botDegraded.other': ['降级：{code}', 'Degraded: {code}'],
  'detail.botDegradedHint': ['这次运行用的不是首选 Bot，原因见右侧说明。', 'This run did not use its first-choice bot; the reason is beside it.'],
  'detail.dispatchCandidates': ['候选：{ids}', 'Candidates: {ids}'],
  'detail.dispatchNoCandidates': ['候选：无（后端都不可用）', 'Candidates: none (no backend available)'],
  'detail.dispatchCache': ['缓存命中，未调模型', 'cache hit — no model call'],
  'detail.dispatchSkipped': ['未进候选：{list}', 'Skipped: {list}'],
  'detail.dispatchBecause': ['理由：{text}', 'Because: {text}'],
  'detail.botSave': ['存为 Bot', 'Save as bot'],
  'detail.botSaveReady': ['已填入「设置 → Bot」的编辑器，确认后手动保存。', 'Loaded into Settings → Bots; review and save it yourself.'],
  'detail.botRerun': ['换 Bot 重跑', 'Rerun with bot'],
  'detail.botRerunPick': ['选择 Bot…', 'Pick a bot…'],
  'detail.botRerunDone': ['已用 Bot {id} 重新开始一次运行。', 'Started a new run with bot {id}.'],
  'detail.botDriftLabel': ['Bot 文件', 'Bot file'],
  'detail.botDrift': ['仓库里的 Bot 文件已忽略（Bot 只从 stateDir 读）：{path}；实际读取 {store}',
    'The repository bot file is ignored (bots come from the state dir only): {path}; reading {store}'],
})

/* Ticket detail (spec 6.5 / 7.4): changes → acceptance → gate results → run records → timeline,
   with the authorization basis and the raw JSON folded at the bottom. Actions are one state-following primary action
   plus a ⋯ menu; destructive ones always confirm (retry, publish MR, accept/reject).
   Data: GET engine/ticket/:id (host increments, contract §4), refreshed every 10s. */

Object.assign(PAGE_TEXT, {
  'detail.failedTitle': ['这次执行失败', 'This run failed'],
  'detail.failedSteps': ['失败步骤：{steps}', 'Failed steps: {steps}'],
  'detail.failedNoChanges': ['执行器没有检测到任何文件改动。检查工单正文是否包含可执行的需求，或看「运行记录」里的 worker 输出后重试。',
    'The executor saw no file changes. Check that the request text is actionable, review the worker output under Run records, then retry.'],
  'detail.failedCli': ['本地 CLI 不可用或未登录。安装/登录 CLI，或在「设置 → Worker → CLI 路径」填写绝对路径后重试。',
    'The local CLI is missing or not logged in. Install/log in, or set its absolute path under Settings → Worker → CLI path, then retry.'],
  // P1 routing: who ran (or would run) a Ticket, independent of ticket status.
  'detail.routeLabel': ['执行路由', 'Route'],
  'detail.routeApplied': ['{backend} · {workType}', '{backend} · {workType}'],
  'detail.routeReadOnly': ['只读', 'read-only'],
  'detail.routeWrite': ['可写', 'write'],
  'detail.workType.analysis': ['需求分析', 'analysis'],
  'detail.workType.review': ['代码 review', 'code review'],
  'detail.workType.test': ['功能测试验证', 'verification'],
  'detail.workType.dev': ['代码开发', 'development'],
  'detail.workType.docs': ['文档', 'documentation'],
  'detail.workType.research': ['联网调研', 'web research'],
  'detail.workType.interactive': ['需提问/确认', 'interactive'],
  'detail.failedTimeout': ['执行超时。缩小需求或调大「执行超时」后重试。', 'The run timed out. Narrow the request or raise the run timeout, then retry.'],
  'detail.failedGate': ['闸门未通过。展开下面的「闸门结果」看失败输出，修复后重试。', 'A gate failed. Open Gate results for the failing output, fix it, then retry.'],
  'detail.failedInternal': ['执行器内部错误（旧版自动执行没有把宿主上下文传给 worker）。该问题已在本次修复中解决，直接点「重试执行」即可。',
    'The executor hit an internal error (the old auto-run path did not pass the host context to the worker). This is fixed; just press Retry.'],
  'detail.failedGeneric': ['可修复工作树或工单正文后点「重试执行」；不需要的失败工单可以在 ⋯ 菜单里忽略。',
    'Fix the worktree or request, then retry; an obsolete failed Ticket can be dismissed from the ⋯ menu.'],
  // One short cause per known failure kind (C9); the raw English text stays one fold below the banner.
  'detail.errorInterrupted': ['执行被插件重载或宿主重启中断。', 'The run was interrupted by a plugin reload or host restart.'],
  'detail.errorInternal': ['执行器内部错误。', 'The executor hit an internal error.'],
  'detail.errorNoChanges': ['worker 没有产生任何文件改动。', 'The worker made no file changes.'],
  'detail.errorCli': ['本地 CLI 缺失或未登录。', 'The local CLI is missing or not signed in.'],
  'detail.errorTimeout': ['执行超时。', 'The run timed out.'],
  'detail.errorGate': ['闸门未通过。', 'A gate failed.'],
  // U-11: any unrecognised host error keeps its English sentence as the *detail* of a Chinese conclusion, and the
  // untruncated text is folded below (`detail.rawError`).
  'detail.errorOther': ['其他原因：{cause}', 'Other cause: {cause}'],
  'detail.rawError': ['技术详情', 'Technical details'],
  'detail.copyTicketId': ['复制工单 ID', 'Copy Ticket ID'],
  'ticket.sectionNav': ['页内跳转', 'Jump to section'],
  'detail.dismiss': ['忽略并清理', 'Dismiss and clean up'],
  'detail.dismissTitle': ['忽略工单', 'Dismiss Ticket'],
  'detail.dismissConfirm': ['将把工单标记为「已忽略」并移出「需要你处理」，同时删除本地分支 {branch} 与工作树 {worktree}（远程分支不自动删除）：{title}',
    'Marks this Ticket as dismissed, removes it from "needs you", and deletes local branch {branch} and worktree {worktree} (the remote branch is not touched): {title}'],
  'detail.dismissRecorded': ['工单已忽略，本地分支与工作树已删除', 'Ticket dismissed; local branch and worktree removed'],
  'detail.dismissRecordedBare': ['工单已忽略', 'Ticket dismissed'],
  'detail.acceptCleanupDone': ['本地工作区与分支已清理', 'Local worktree and branch cleaned up'],
  'detail.acceptCleanupFailedShort': ['验收已记录，但本地工作区清理失败', 'Accepted; local cleanup failed'],
  'detail.acceptCleanupFailed': ['验收已记录，但本地工作区清理失败：{reason}', 'Accepted; local cleanup failed: {reason}'],
  'ticket.dryRunUnavailable': ['执行器未启用，干跑不可用。', 'The executor is disabled; dry run is unavailable.'],

  // ---- P1 §3.2: the run's worktree diff, read on demand (the executor never stores the patch) --------------------
  'ticket.diffOpenFile': ['查看 {path} 的 diff', 'View the diff of {path}'],
  'ticket.mergeRepairStarted': ['已开始解决冲突并重推，完成后会自动重新核对 CI 与合并。',
    'Conflict repair started; CI and the merge will be checked again when it finishes.'],
  'detail.mergeBlockedTitle': ['合并被阻塞', 'Merge blocked'],
  'detail.mergeBlockedConflict': ['分支与目标分支冲突，自动合并过不去。可以在下方「解决冲突并重推」：先 rebase 到最新基线，能干净 rebase 就直接重推；有冲突则在新基线上重做这次改动，然后重推同一个分支和 MR。',
    'The branch conflicts with the target, so the automatic merge cannot land. "Rebase and re-push" rebases onto the current base — a clean rebase is pushed as-is, a conflicting one rebuilds the change on the new base — then pushes the same branch and MR again.'],
  'detail.mergeBlockedPolicy': ['合并被仓库策略挡住（审批、讨论或保护分支），自动重推解决不了；请到 MR 里处理后点「核对合并/UAT」。',
    'Repository policy blocks the merge (approvals, discussions or a protected branch); a re-push cannot fix that. Settle it on the MR, then use "Verify merge/UAT".'],
  'detail.mergeBlockedTransient': ['GitLab 暂时无法判定可合并性，自动巡检会继续核对；也可以点「刷新 CI」立即重试。',
    'GitLab cannot settle mergeability right now; the automatic check keeps watching. "Refresh CI" retries immediately.'],
  'detail.mergeBlockedDetail': ['GitLab 判定：{detail}', 'GitLab says: {detail}'],
  'detail.mergeRepair': ['解决冲突并重推', 'Rebase and re-push'],
  'detail.mergeRepairTitle': ['解决冲突并重推？', 'Rebase and re-push?'],
  'detail.mergeRepairConfirm': ['会把分支 {branch} rebase 到最新目标分支并强制推送（--force-with-lease），然后重跑闸门；有冲突时会在新基线上重做这次改动。MR 会跟随新提交：{title}',
    'Rebases {branch} onto the current target branch and force-pushes it with a lease, then re-runs the gates; a conflicting rebase rebuilds the change on the new base. The MR follows the new commit: {title}'],
  'detail.confirmMergeRepair': ['重推', 'Re-push'],
  'detail.mergeRepairUnavailable': ['执行器未启用、未允许推送，或缺少远端令牌，无法重推。',
    'The executor is off, push is not allowed, or the remote token is missing: the branch cannot be re-pushed.'],
  'ticket.autoVerifyLimit': ['自动巡检已在同一提交上用完 3 次，不会继续刷新；点右上角 ⋯ →「核对合并/UAT」手动刷新。',
    'Automatic checks for this commit are used up; open ··· → “Verify merge/UAT” to refresh.'],
  'ticket.diffTitle': ['改动 diff', 'Change diff'],
  'ticket.diffLoading': ['正在读取 diff…', 'Reading the diff…'],
  'ticket.diffUnavailable': ['这个工单既没有可读取的工作树，也没有交付时保存的补丁（可能还没执行）。',
    'This Ticket has neither a readable worktree nor a patch saved at delivery (it may not have run yet).'],
  'ticket.diffNotGit': ['工作树不是 git 工作树，读不了 diff。', 'The worktree is not a git work tree, so its diff cannot be read.'],
  'ticket.diffFailed': ['读取 diff 失败（git 报错）。', 'Reading the diff failed (git error).'],
  'ticket.diffTicketGone': ['这个工单已经不在引擎里（可能被删除或重置），这次执行的 diff 读不到了。',
    'This Ticket is no longer in the engine (it may have been deleted or reset), so the diff of that run cannot be read.'],
  'ticket.diffEmpty': ['这次执行没有留下改动。', 'This run left no changes.'],
  'ticket.diffSummary': ['{files} 个文件 · +{additions} −{deletions}', '{files} files · +{additions} −{deletions}'],
  'ticket.diffRun': ['运行 {run}', 'Run {run}'],
  'ticket.diffCandidate': ['候选 {candidate} · {sha}', 'Candidate {candidate} · {sha}'],
  'ticket.diffCandidateOpen': ['审阅候选差异', 'Review candidate diff'],
  'ticket.diffPinnedUnavailable': ['所选运行或候选的原始差异不可用。请从运行记录选择可审阅的候选。',
    'The original diff for this run or candidate is unavailable. Select a reviewable candidate from the run history.'],
  'ticket.diffWorktree': ['当前工作树（未冻结）', 'Current worktree (unfrozen)'],
  'ticket.diffSavedPatch': ['交付时保存的工单补丁', 'Ticket patch saved at delivery'],
  'ticket.previousRun': ['接手自 {run}', 'Continued from {run}'],
  'ticket.diffBase': ['基线 {sha}', 'Base {sha}'],
  'ticket.diffCopy': ['复制 diff', 'Copy diff'],
  'ticket.diffTruncated': ['diff 超过 {limit}，只显示前面一部分；{omitted} 个文件未显示。',
    'The diff is larger than {limit}; only its first part is shown and {omitted} files are omitted.'],
  'ticket.diffOmitted': ['{count} 个文件未显示（过大或属于敏感路径）。', '{count} files are omitted (too large or sensitive paths).'],

  // ---- P2: append requirements and rerun on the same worktree ---------------------------------------------------
  'ticket.revisionTitle': ['追加要求（重跑）', 'Add a requirement (rerun)'],
  'ticket.revisionHint': ['保留当前工作树的改动，也接着上一轮的对话改；跑完再看新 diff，确认后再发布。',
    'Keeps the current worktree changes and reruns the Ticket as a dry run; review the new diff, then publish.'],
  'ticket.resumedTag': ['续接上一轮', 'Continued'],
  'ticket.resumedHint': ['这次运行接着上一轮的会话改，不是重新认识一遍仓库。',
    'This run kept the earlier conversation instead of meeting the repository again.'],
  'ticket.revisionPlaceholder': ['哪里不对、要改成什么、验收标准…', 'What is wrong, what to change, how it will be accepted…'],
  'ticket.revisionSubmit': ['追加并重跑', 'Add and rerun'],
  'ticket.revisionRequired': ['先写要追加的要求', 'Write the requirement first'],
  'ticket.revisionStarted': ['已追加要求，开始干跑重跑', 'Requirement added; dry run started'],
  'ticket.revisionHistory': ['修订历史（{count}）', 'Revisions ({count})'],
  'ticket.revisionWorking': ['工单正在执行，等这一轮结束再追加要求。', 'The Ticket is running; add the requirement after this run.'],
  'ticket.revisionAwaitingAnswer': ['工单在等你回答 worker 的问题，请先用「回答」再追加要求。',
    'The Ticket is waiting for your answer; answer it first.'],
  'ticket.revisionEnded': ['工单已结束或已验收，不能再追加要求。', 'The Ticket ended or was accepted; no further requirements.'],

  // ---- P0: a run parked on a failing gate (contract §1.1/§3.2) ---------------------------------------------------
  'detail.gateTitle': ['闸门「{name}」未通过，执行已暂停', 'Gate “{name}” failed and the run is parked'],
  'detail.gateIntro': ['放行会跳过这个闸门并继续提交、推送与创建 MR；重试只重跑闸门；终止会以失败结束这张工单。失败证据保留在运行记录里。',
    'Release skips this gate and continues commit, push and MR; Retry re-runs the gates; Stop ends the Ticket as failed. The failing evidence stays on the run.'],
  'detail.gateExit': ['退出码', 'Exit code'],
  'detail.gateTimedOut': ['是否超时', 'Timed out'],
  'detail.gateChanged': ['改动文件', 'Changed files'],
  'detail.gateOutput': ['失败输出（末尾）', 'Failing output (tail)'],
  'detail.gateNoOutput': ['没有捕获到输出。', 'No captured output.'],
  'detail.gateRelease': ['放行并继续', 'Release and continue'],
  'detail.gateRetry': ['重试该闸门', 'Retry the gates'],
  'detail.gateStop': ['终止工单', 'Stop the Ticket'],
  'detail.gateReleaseTitle': ['放行这个闸门？', 'Release this gate?'],
  'detail.gateReleaseConfirm': ['会跳过闸门「{name}」并继续提交、推送与创建 MR；失败证据保留在运行记录里。只有当失败可以接受时才放行：{title}',
    'Skips gate “{name}” and continues commit, push and MR. The failing evidence stays on the run. Release only when the failure is acceptable: {title}'],
  'detail.gateStopTitle': ['终止这个工单？', 'Stop this Ticket?'],
  'detail.gateStopConfirm': ['工单会以「人工终止」结束，工作树与失败证据保留：{title}',
    'The Ticket ends as stopped by a person; the worktree and the failing evidence stay: {title}'],
  'detail.gateReleased': ['闸门已放行，继续执行。', 'Gate released; the run continues.'],
  'detail.gateRetried': ['闸门重跑完成，结果见运行记录。', 'Gates re-run; see Run records.'],
  'detail.gateStopped': ['工单已终止。', 'Ticket stopped.'],
  'detail.restoreCandidate': ['回到候选版本', 'Rework from candidate'],
  'detail.candidateRestored': ['已回到候选版本，冻结后的修改已丢弃。', 'Back on the candidate; later edits were discarded.'],
  'detail.gatePendingTag': ['未通过 · 待处理', 'Failed · pending'],
  'detail.gatePolicy': ['失败策略：{policy}', 'Failure policy: {policy}'],
  'detail.gatePolicyMixed': ['失败策略按闸门不同', 'Failure policy differs per gate'],
  'detail.gateYes': ['是', 'Yes'],
  'detail.gateNo': ['否', 'No'],

  // ---- P0: independent acceptance line under the header ----------------------------------------------------------
  'detail.acceptLinePending': ['待你验收', 'Waiting for your sign-off'],
  'detail.acceptLineAccepted': ['已验收 · {time}', 'Accepted · {time}'],
  'detail.acceptLineRejected': ['已打回 · {time}', 'Rejected · {time}'],
  'detail.acceptLineJump': ['去验收', 'Go to acceptance'],
  'detail.acceptLineView': ['查看验收', 'View acceptance'],

  // ---- P0: run stop reasons and the worker trace -----------------------------------------------------------------
  'ticket.trace': ['执行轨迹', 'Execution trace'],
  'ticket.traceAssistant': ['助手消息', 'Assistant message'],
  'ticket.traceToolCall': ['工具调用', 'Tool call'],
  'ticket.traceToolResult': ['工具结果', 'Tool result'],
  'ticket.traceTurnEnd': ['回合结束', 'Turn end'],
  'ticket.traceError': ['错误事件', 'Error event'],
  'ticket.traceCount': ['执行轨迹（{count} 条）', 'Execution trace ({count})'],

  // ---- P0: a missing Ticket is not a broken connection -----------------------------------------------------------
  'detail.ticketMissing': ['找不到该工单', 'Ticket not found'],
  'detail.ticketMissingHint': ['它可能已被删除，或链接里的 ID 不正确。返回列表看看现有工单。',
    'It may have been removed, or the id in the link is wrong. Go back to the list to see the current Tickets.'],

  // ---- P1-2: operation detail (trigger, handoff, worker report) -------------------------------------------------
  'detail.handoff': ['交接摘要', 'Handoff'],
  'detail.compliance': ['方法合规与评审', 'Method compliance & review'],
  'detail.handoffNext': ['下一步：{next}', 'Next: {next}'],
  'detail.handoffPackage': ['交接包', 'Handoff package'],
  'detail.handoffPackageLine': ['版本 v{version} · 摘要 {digest}', 'Version v{version} · digest {digest}'],

  // ---- 任务交接卡：一个人接手前要核对的事实聚合（docs/handoff.md §面板中的任务交接）-----------------------------
  'ticket.handoffCard': ['任务交接', 'Handover'],
  'detail.handoffContract': ['契约', 'Contract'],
  'detail.handoffRun': ['运行', 'Run'],
  'detail.handoffCandidate': ['冻结候选', 'Frozen candidate'],
  'detail.handoffGate': ['闸门', 'Gates'],
  'detail.handoffGatePending': ['待决定：{name}', 'Waiting: {name}'],
  'detail.handoffGateSummary': ['{passed}/{total} 通过', '{passed}/{total} passed'],
  'detail.handoffGateSummaryFailed': ['{passed}/{total} 通过 · {failed} 未通过', '{passed}/{total} passed · {failed} failed'],
  'detail.handoffGateLink': ['查看闸门结果', 'View gate results'],
  'detail.handoffEvidence': ['验收证据', 'Acceptance evidence'],
  'detail.handoffEvidenceChanged': ['构建已更新', 'Build updated'],
  'detail.handoffEvidenceSame': ['构建未变化', 'Build unchanged'],
  'detail.handoffEvidenceLink': ['查看验收证据', 'View acceptance evidence'],
  'detail.handoffDelivery': ['交付', 'Delivery'],
  'detail.handoffCompleted': ['已完成', 'Completed'],
  'detail.handoffOpen': ['未决', 'Open'],
  'detail.handoffNextStep': ['下一步', 'Next'],
  'detail.handoffFiles': ['{count} 个文件', '{count} files'],
  'detail.handoffPrevRunLabel': ['上一次运行', 'Previous run'],
  'detail.handoffNoCandidate': ['还没有冻结候选', 'No frozen candidate yet'],
  'detail.handoffNoSummary': ['这一次运行没有留下交接摘要', 'This run left no handover summary'],
  'detail.handoffOpenNone': ['没有记录在案的等待项', 'Nothing recorded is waiting'],
  'detail.handoffOpenAnswer': ['执行在等你回答', 'The run is waiting for your answer'],
  'detail.handoffOpenGate': ['闸门待决定', 'A gate is waiting for a decision'],
  'detail.handoffOpenFailed': ['失败待处理', 'Failed, needs handling'],
  'detail.handoffOpenUnknownExit': ['无法直接恢复（未知退出）', 'Cannot resume (unknown exit)'],
  'detail.handoffOpenHeld': ['闸门已通过，等待独立复核与交付许可', 'Gates passed; awaiting independent review and delivery approval'],
  'detail.handoffNextWait': ['等这一轮跑完', 'Wait for this run to finish'],
  'detail.handoffNextAnswer': ['回答后以新运行继续', 'Answer to continue as a new run'],
  'detail.handoffNextGate': ['选择放行、重试或停止', 'Release, retry or stop the gate'],
  'detail.handoffNextResume': ['恢复被中断的运行', 'Resume the interrupted run'],
  'detail.handoffNextRerun': ['无法直接恢复，按新运行重跑', 'Cannot resume directly; replay it as a new run'],
  'detail.handoffNextRetry': ['重试失败的运行', 'Retry the failed run'],
  'detail.handoffNextPublish': ['发布到 MR', 'Publish to an MR'],
  'detail.handoffNextAccept': ['审阅证据并验收', 'Review the evidence and sign off'],
  'detail.handoffNextGo': ['去处理', 'Go'],
  'detail.handoffNextAccepted': ['已验收，无待办', 'Accepted; nothing is waiting'],
  'detail.handoffNextEnded': ['工单已结束，无需操作', 'The Ticket is closed; nothing to do'],
  'detail.handoffNextIdle': ['没有待办动作', 'Nothing to do'],
  'detail.handoffNextReportReady': ['报告已交付：审阅结论并验收', 'Report delivered: review the findings and sign off'],
  'detail.handoffTechnical': ['技术信息', 'Technical details'],
  'detail.handoffSummaryExpand': ['展开完整摘要', 'Show full summary'],
  'detail.handoffSummaryCollapse': ['收起', 'Collapse'],
  'detail.handoffChangedFiles': ['改动文件（{count}）', 'Changed files ({count})'],
  'detail.handoffNoChangedReport': ['本次未改动文件', 'No files were changed in this run'],
  'detail.handoffReportDelivery': ['报告交付 · 无冻结候选', 'Report delivery · no frozen candidate'],
  'detail.report': ['执行报告', 'Worker report'],
  'detail.reportProgress': ['进度（{count}）', 'Progress ({count})'],
  'detail.reportArtifacts': ['产物（{count}）', 'Artifacts ({count})'],
  'detail.reportVerify': ['验证项（{count}）', 'Verify ({count})'],
  'detail.reportExpected': ['期望输出：{text}', 'Expected: {text}'],

  // ---- P1-3: acceptance rounds -----------------------------------------------------------------------------------
  'detail.acceptStatus.unverified': ['未验收', 'Not verified'], 'detail.acceptStatus.verifying': ['验收中', 'Verifying'],
  'detail.acceptStatus.delivered': ['已送达', 'Delivered'], 'detail.acceptStatus.accepted': ['已验收', 'Accepted'],
  'detail.acceptStatus.rejected': ['已打回', 'Rejected'], 'detail.acceptStatus.closed': ['已关闭', 'Closed'],
  'detail.acceptStatus.errored': ['验收异常', 'Errored'],
  'detail.acceptRound': ['第 {round} 轮 · {status}', 'Round {round} · {status}'],
  'detail.acceptCheck.pending': ['待检查', 'Pending'], 'detail.acceptCheck.passed': ['通过', 'Passed'],
  'detail.acceptCheck.failed': ['失败', 'Failed'], 'detail.acceptCheck.errored': ['异常', 'Errored'],
  'detail.acceptCheck.skipped': ['跳过', 'Skipped'],
  'detail.acceptCheckOutput': ['输出（末尾）', 'Output (tail)'],
  'detail.acceptRequirement': ['验收要求：{text}', 'Requirement: {text}'],
  'detail.acceptIntents': ['打回原因', 'Rejection reasons'],
  'detail.acceptIntentsHint': ['勾选打回原因（可选），执行器会在下一轮据此修正。',
    'Tick the rejection reasons (optional); the executor uses them in the next round.'],
  'detail.intentUnmet': ['未满足需求', 'Requirement unmet'],
  'detail.intentNewIdea': ['有新想法', 'New idea'],
  'detail.intentNoEvidence': ['缺少证据', 'Missing evidence'],
  'detail.userDecision.accepted': ['已验收', 'Accepted'],
  'detail.userDecision.rejected': ['已打回', 'Rejected'],
  'detail.userDecision.overridden': ['已放行', 'Overridden'],

  // ---- P1-7: ticket activities -----------------------------------------------------------------------------------
  'ticket.activities': ['活动', 'Activity'],
  'ticket.activityFold': ['宿主活动记录（{count}）', 'Host activity ({count})'],
  'ticket.filesShowAll': ['显示更多（共 {count} 个）', 'Show all ({count})'],
  'ticket.filesCollapse': ['收起', 'Collapse'],
  'ticket.activityEmpty': ['还没有活动记录。', 'No activity yet.'],
  'ticket.activityMore': ['共 {total} 条，显示最近 {shown} 条', '{total} total, showing the latest {shown}'],
  'activity.created': ['创建工单', 'Ticket created'], 'activity.status': ['状态变化', 'Status changed'],
  'activity.trigger': ['触发', 'Triggered'], 'activity.run': ['执行', 'Run'], 'activity.gate': ['闸门', 'Gate'],
  'activity.acceptance': ['验收', 'Acceptance'], 'activity.reply': ['回复来源', 'Replied to the Source'],
  'activity.dismiss': ['忽略', 'Dismissed'], 'activity.comment': ['评论', 'Comment'], 'activity.resume': ['恢复', 'Resumed'],
  'activity.revision': ['追加要求', 'Revision'], 'activity.runCheck': ['核对放行', 'Run verified'],

  // ---- P1-4 / P1-5: parked question and interrupted resume ------------------------------------------------------
  'detail.answerTitle': ['执行在等你回答', 'The run is waiting for your answer'],
  'detail.answerHint': ['回答后会以新的运行重新执行整张工单，之前的工作区与改动会复用。',
    'The Ticket re-runs as a new run with this answer in context; the worktree and changes are reused.'],
  'detail.answerQuestion': ['问题：{text}', 'Question: {text}'],
  'detail.answerOptions': ['可选回答', 'Suggested answers'],
  'detail.answerPlaceholder': ['输入回答…', 'Type an answer…'],
  'detail.answerSubmit': ['提交回答', 'Submit answer'],
  'detail.answerRequired': ['请先填写回答。', 'Type an answer first.'],
  'detail.answerSent': ['回答已提交，执行将继续。', 'Answer submitted; the run continues.'],
  // D2-04: a parked question had no exit — the only action was answering. Abandoning is now offered here.
  'detail.answerAbandon': ['放弃这张工单', 'Abandon this Ticket'],
  'detail.answerAbandonHint': ['如果不需要这次改动，可以放弃：工单会被忽略，本地分支与工作树一并删除。',
    'If you do not need this change, abandon it: the Ticket is dismissed and its local branch and worktree are removed.'],
  'detail.answerHistory': ['此前的回答（{count}）', 'Previous answers ({count})'],
  'detail.resume': ['继续执行', 'Resume run'],
  'detail.resumeBusy': ['正在继续…', 'Resuming…'],
  'detail.resumed': ['已继续执行。', 'Run resumed.'],
  'detail.resumeTitle': ['继续这个中断的运行？', 'Resume this interrupted run?'],
  'detail.resumeConfirm': ['会从中断的检查点继续；没有检查点时重跑整单：{title}',
    'Continues from the interrupted checkpoint (re-runs the Ticket when there is none): {title}'],
  'detail.stoppedHint': ['上一次运行已按人工请求停止，工作树与检查点保留，可以继续执行。',
    'The last run was stopped by a person; its worktree and checkpoint are kept and it can resume.'],
  'detail.resumeUnverified': ['原运行是否退出仍待核对。确认前不能接手。',
    'The previous run’s exit is unverified. Takeover is blocked until verified.'],
  'detail.ackOpen': ['核对并放行', 'Verify and unblock'],
  'detail.ackLabel': ['核对原因（必填）', 'Verification note (required)'],
  'detail.ackPlaceholder': ['例如：确认原 worker 已退出，工作树无未保存改动', 'e.g. confirmed the old worker exited and the worktree has no unsaved changes'],
  'detail.ackHint': ['核对只放行启动新运行，不改写旧运行与检查点。', 'Verification only unblocks a new run; the old run and its checkpoint are not rewritten.'],
  'detail.ackReasonRequired': ['请填写核对原因。', 'Enter a reason for the verification.'],
  'detail.ackSubmit': ['记录核对', 'Record verification'],
  'detail.ackBusy': ['记录中…', 'Recording…'],
  'detail.ackCancel': ['取消', 'Cancel'],
  'detail.ackDone': ['已记录核对，可以重新运行。', 'Verification recorded; you can run again.'],
  'detail.ackRecorded': ['已由 {by} 于 {at} 核对放行', 'Verified by {by} at {at}'],
  'detail.rerun': ['重新运行', 'Run again'],
  'detail.interruptedHint': ['上一次运行被插件重载或宿主重启中断，可以从检查点继续。',
    'The last run was interrupted by a plugin reload or host restart; it can resume from its checkpoint.'],

  // ---- P2-1: ticket-level automation ----------------------------------------------------------------------------
  'auto.section': ['自动化', 'Automation'],
  'auto.enabled': ['自动运行', 'Run automatically'],
  'auto.mode': ['模式', 'Mode'],
  'auto.modeOff': ['关闭', 'Off'],
  'auto.modeHeartbeat': ['固定间隔', 'Fixed interval'],
  'auto.modeSchedule': ['每天', 'Daily'],
  'auto.interval': ['间隔（分钟）', 'Interval (minutes)'],
  'auto.intervalHint': ['10–1440 分钟；固定间隔每次到点自动跑一轮。', '10–1440 minutes; each heartbeat runs one automatic round.'],
  'auto.at': ['每天时间', 'Time of day'],
  'auto.atHint': ['本机本地时间，格式 HH:mm。', 'Local machine time, HH:mm.'],
  'auto.maxExecutions': ['执行次数上限', 'Execution limit'],
  'auto.maxExecutionsPlaceholder': ['例如：10', 'e.g. 10'],
  'auto.maxExecutionsHint': ['留空表示不限；只统计自动触发的次数。', 'Leave empty for unlimited; only automatic runs are counted.'],
  'auto.save': ['保存自动化', 'Save automation'],
  'auto.saved': ['自动化已保存。', 'Automation saved.'],
  'auto.disabledNote': ['保存后生效；仍受「执行器启用」、推送权限与暂停开关约束。',
    'Takes effect on save; still bounded by “executor enabled”, push permission and the pause switch.'],
  'auto.nextRun': ['下次运行', 'Next run'],
  'auto.executions': ['自动执行', 'Auto executions'],
  'auto.executionsValue': ['{count} 次', '{count}×'],
  'auto.executionsLimit': ['{count} / {max} 次', '{count} / {max}'],
  'auto.lastRun': ['上次运行', 'Last run'],
  'auto.lastSkip': ['上次跳过原因', 'Last skip reason'],
  'auto.lastTrigger': ['上次触发方式', 'Last trigger'],
  'auto.triggerHeartbeat': ['固定间隔', 'Heartbeat'],
  'auto.triggerSchedule': ['每天定时', 'Daily schedule'],

  // ---- P2-2: gate onFail policy + automatic repair rounds --------------------------------------------------------
  'gate.onFailAutoRepair': ['自动修复', 'Auto-repair'],
  'gate.onFailManual': ['人工', 'Manual'],
  'gate.onFailHintAutoRepair': ['失败时先尝试自动修复，仍失败才停下等人。', 'On failure the executor first tries an automatic repair, then parks for a person.'],
  'gate.onFailHintManual': ['失败时直接停下等人处理。', 'On failure the run parks for a person immediately.'],
  'gate.exitCode': ['exit {code}', 'exit {code}'],
  'gate.timedOut': ['超时', 'Timed out'],
  'gate.passed': ['通过', 'Passed'],
  'gate.failed': ['未通过', 'Failed'],
  'detail.repairRun': ['自动修复 {attempts}/{max} 轮', 'Auto-repair {attempts}/{max}'],
  'detail.repairRunHint': ['这一轮执行里自动修复的轮数与结果（maxRepairRounds 控制上限）。',
    'Automatic repair rounds in this run and their outcome (bounded by maxRepairRounds).'],
  'detail.repairSucceeded': ['成功', 'Succeeded'],
  'detail.repairFailed': ['失败', 'Failed'],
  'detail.repairExhausted': ['已用尽', 'Exhausted'],
  'detail.repairNone': ['未触发', 'Not triggered'],

  // ---- WIG a11y/UX audit (2026-11-13): action-specific confirms and the small copy fixes --------------------------
  'detail.confirmRetry': ['重试执行', 'Retry run'],
  'detail.confirmPublish': ['发布并开 MR', 'Publish and open MR'],
  'detail.confirmStop': ['终止工单', 'Stop Ticket'],
  'detail.confirmDismiss': ['忽略并删除分支', 'Dismiss and delete branch'],
  'detail.confirmGateRelease': ['放行闸门', 'Release gate'],
  'detail.confirmAcceptPass': ['确认验收通过', 'Accept delivery'],
  'detail.confirmAcceptFail': ['确认打回', 'Reject delivery'],
  'detail.answerLabel': ['你的回答', 'Your answer'],
  'detail.dismissCleanupFailed': ['已忽略该工单，但清理失败：{reason}。本地分支或工作树可能仍在，请手动清理。',
    'Ticket dismissed, but cleanup failed: {reason}. The local branch or worktree may still exist; clean it up manually.'],
  'auto.intervalInvalid': ['间隔必须是 10–1440 之间的整数分钟。', 'Interval must be a whole number of minutes between 10 and 1440.'],
  'auto.atInvalid': ['时间格式应为 HH:mm。', 'Time must use the HH:mm format.'],
  'auto.maxExecutionsInvalid': ['执行次数上限应为 1–10000 的整数，或留空。',
    'Execution limit must be a whole number between 1 and 10000, or empty.'],
  'auto.saving': ['保存中…', 'Saving…'],
  'ticket.traceCountOmitted': ['执行轨迹（共 {count} 条，显示最近 {shown} 条）',
    'Execution trace ({count} total, latest {shown} shown)'],
})

/** Run step name → PAGE_TEXT key suffix; gate steps are labelled with their gate name. */
export const TICKET_STEP_KEYS = {
  'prepare-worktree': 'prepareWorktree',
  'prepare-repo': 'prepareRepo',
  'export-repo': 'exportRepo',
  worker: 'worker',
  'changed-paths': 'changedPaths',
  'bootstrap:pnpm': 'bootstrap',
  finish: 'finish',
  commit: 'commit',
  push: 'push',
  'merge-request': 'mergeRequest',
  error: 'error',
  publish: 'publish',
}

export function ticketStepLabel(t, name) {
  const text = String(name ?? '')
  if (text.startsWith('gate:')) return `${pt(t, 'ticket.step.gate')}：${pt(t, `gate.${text.slice(5)}`)}`
  const key = TICKET_STEP_KEYS[text]
  return key ? pt(t, `ticket.step.${key}`) : text
}

/** Gate names with a translated label (standards/backend/frontend); an unknown gate keeps its raw name. */
export const TICKET_GATE_NAMES = ['standards', 'backend', 'frontend']
export function ticketGateLabel(t, name) {
  const text = String(name ?? '')
  return TICKET_GATE_NAMES.includes(text) ? pt(t, `gate.${text}`) : (text || '—')
}

/** run step state → status shape. */
export const STEP_STATE = { ok: 'done', running: 'ongoing', failed: 'error', pending: 'idle' }

/** Absolute short stamp for the detail timeline and the acceptance line; the full time goes in title. */
export function ticketStamp(value, lang) {
  const date = new Date(value ?? '')
  if (Number.isNaN(date.getTime())) return typeof value === 'string' ? value : ''
  // Intl keeps the stamp consistent with when/fullTime and follows the active language (it used to be a hand-rolled
  // fixed `MM-DD HH:mm`, which ignored the English locale entirely).
  return new Intl.DateTimeFormat(timeLocale(lang), { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(date)
}

/** Scrolls stay instant for reduced-motion users; the shared util helper is owned by another file, so this one is local. */
export function ticketReduceMotion() {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

/** Timeline timestamps are read as absolute times first (critique #11): no "20 小时前" at the start of a row. */
export function TicketStamp({ at }) {
  const { t } = usePanel()
  return <time dateTime={at} title={fullTime(at, t.lang)}>{ticketStamp(at, t.lang)}</time>
}

/**
 * One event stream for the ticket: created, the *final* state of every run step, and the verification result.
 *
 * The executor logs a step twice while it runs (a `running` transition, then the final state), so a naive dump shows
 * every step as a spinner-looking "turn" followed by a duplicate check. Only the last state per step per run is a
 * fact worth showing; transient `running`/`pending` rows and the duplicated dry-run start are dropped here.
 */
export function ticketEvents(t, ticket, runs) {
  const events = []
  const seen = new Set()
  const add = event => {
    if (typeof event.at !== 'string' || !event.at) return
    const key = [event.at, event.stepName ?? event.labelKey, event.state, event.detail ?? '', event.sha ?? ''].join('|')
    if (seen.has(key)) return
    seen.add(key)
    events.push(event)
  }
  add({ at: ticket.createdAt, labelKey: 'ticket.event.created', state: 'done' })
  for (const run of runs) {
    const failed = run.status === 'failed'
    add({ at: run.startedAt, labelKey: 'ticket.event.runStarted', state: failed ? 'error' : 'done', dry: Boolean(run.dryRun) })
    // Keep only the final record of each step name inside this run.
    const finalSteps = new Map()
    for (const step of Array.isArray(run.steps) ? run.steps : []) {
      if (!step?.name) continue
      const previous = finalSteps.get(step.name)
      if (!previous || String(step.at ?? '') >= String(previous.at ?? '')) finalSteps.set(step.name, step)
    }
    const ordered = [...finalSteps.values()].sort((left, right) => String(left.at ?? '').localeCompare(String(right.at ?? '')))
    for (const step of ordered) {
      if (step.state === 'running' || step.state === 'pending') continue
      // A commit/push step records the full 40-char SHA; the timeline shows 7 chars plus a copy button (critique #11).
      const sha = typeof step.sha === 'string' && step.sha ? step.sha : undefined
      // The `error` step repeats run.error, and a reconcile step can carry the same English cause; map any known
      // failure wording to the Chinese cause, keeping the raw text on hover (C9).
      const rawDetail = String(step.message ?? step.error ?? step.branch
        ?? (step.exitCode !== undefined ? pt(t, 'gate.exitCode', { code: step.exitCode }) : ''))
      const mapped = failureKnown(rawDetail)
      const detail = mapped ? failureLabel(t, rawDetail) : rawDetail
      add({ at: step.at, stepName: step.name, state: STEP_STATE[step.state] ?? 'idle', detail,
        detailTitle: mapped ? rawDetail : undefined, sha, dry: Boolean(run.dryRun) })
    }
    const runFailure = codedFailure(t, run.error, run.errorI18n)
    if (runFailure) add({ at: run.endedAt ?? run.startedAt, labelKey: 'ticket.event.runFailed', state: 'error',
      detail: runFailure, detailTitle: run.error ? String(run.error) : undefined })
  }
  const verification = ticket.links?.verification
  if (verification?.at) {
    const bad = verification.uat && verification.uat.ok === false
    add({ at: verification.at, labelKey: 'ticket.event.verified', state: bad ? 'error' : verification.merged ? 'done' : 'idle',
      detail: verification.uat ? (verification.uat.ok ? liveText('UAT 可访问', 'UAT reachable') : String(verification.uat.error ?? liveText('UAT 不可访问', 'UAT unreachable'))) : '' })
  }
  if (ticket.updatedAt && !events.some(event => event.at === ticket.updatedAt)) {
    add({ at: ticket.updatedAt, labelKey: 'ticket.event.updated', state: 'done' })
  }
  return events.sort((left, right) => String(left.at ?? '').localeCompare(String(right.at ?? '')))
}

export const TIMELINE_RECENT = 8
// A wide changes rail can hold dozens of paths; the list shows this many before the "show more" control.
export const CHANGES_FILES_RECENT = 5

/** Timeline with a vertical axis, shape-coded dots and a timestamp per event; long histories collapse to the latest.
    The control is a real disclosure: the older events live in their own region, present but hidden while collapsed, so
    aria-expanded and the rendered state never disagree (audit B round two). */
export function TicketTimeline({ ticket, runs }) {
  const { t } = usePanel()
  const [expanded, setExpanded] = useState(false)
  const events = ticketEvents(t, ticket, runs)
  const older = events.length > TIMELINE_RECENT ? events.slice(0, events.length - TIMELINE_RECENT) : []
  const recent = events.length > TIMELINE_RECENT ? events.slice(-TIMELINE_RECENT) : events
  const renderEvent = (event, index) => <li key={`${event.at ?? ''}-${index}`} className="sa-event">
    <div className="sa-event-actor">
      <StatusIcon state={event.state} size={14} />
      <TicketStamp at={event.at} />
      <span>{event.stepName ? ticketStepLabel(t, event.stepName) : pt(t, event.labelKey)}</span>
      {event.dry ? <Tag tone="outline">{pt(t, 'ticket.dryTag')}</Tag> : null}
    </div>
    {event.sha
      ? <div className="sa-actions">
        <code className="sa-mono" title={event.sha}>{String(event.sha).slice(0, 7)}</code>
        <CopyButton value={event.sha} />
        {event.detail ? <span className="sa-hint" title={event.detailTitle}>{event.detail}</span> : null}
      </div>
      : event.detail ? <p className="sa-event-text" title={event.detailTitle}>{event.detail}</p> : null}
  </li>
  return <>
    {older.length
      ? <p className="sa-hint">{pt(t, 'ticket.timelineRecent', { count: recent.length, total: events.length })}</p>
      : null}
    {older.length
      ? <ol id="sa-timeline-more" className="sa-timeline" hidden={!expanded}>{older.map(renderEvent)}</ol>
      : null}
    <ol id="sa-timeline-events" className="sa-timeline">{recent.map(renderEvent)}</ol>
    {older.length
      ? <div className="sa-actions" style={{ marginTop: 'var(--sa-sp-8)' }}>
        <Button variant="ghost" size="sm" icon={expanded ? 'chevron-up' : 'chevron-down'}
          aria-expanded={expanded} aria-controls="sa-timeline-more"
          onClick={() => setExpanded(value => !value)}>
          {expanded ? pt(t, 'ticket.timelineCollapse') : pt(t, 'ticket.timelineShowAll', { count: events.length })}
        </Button>
      </div>
      : null}
  </>
}

/** worker event type (P0 §1.1 trace) → icon, label and the shape its row gets. */
/** Stop reasons that mean the run did not deliver: those traces open by default (§13.1). 'done', 'stopped',
 *  'merged' and friends are normal endings and stay folded. */
export const RUN_FAILURE_STOP_REASONS = ['error', 'timeout', 'gate_failed', 'worker_failed', 'prepare_failed',
  'push_failed', 'mr_failed', 'interrupted', 'refused', 'repair_limit']

export const TRACE_KINDS = {
  assistant: { icon: 'message', state: 'ongoing', labelKey: 'ticket.traceAssistant' },
  tool_call: { icon: 'settings', state: 'ongoing', labelKey: 'ticket.traceToolCall' },
  tool_result: { icon: 'check', state: 'done', labelKey: 'ticket.traceToolResult' },
  turn_end: { icon: 'circle-check', state: 'done', labelKey: 'ticket.traceTurnEnd' },
  error: { icon: 'alert-triangle', state: 'error', labelKey: 'ticket.traceError' },
}
export const TRACE_LIMIT = 80

/**
 * Folded renders its children even while closed; a trace of up to 80 rows should build its DOM only once opened
 * (audit P3). Markup and classes mirror the shared Folded, which stays untouched for the other pages.
 */
export function TicketLazyFolded({ summary, children, defaultOpen = false }) {
  const [open, setOpen] = useState(defaultOpen)
  return <details className="sa-folded" open={defaultOpen || undefined}
    onToggle={event => setOpen(event.currentTarget.open)}>
    <summary className="sa-folded-summary"><Icon name="chevron-right" size={14} /><span>{summary}</span></summary>
    {open ? <div className="sa-folded-body">{children}</div> : null}
  </details>
}

/** The normalised worker events kept on the run (never more than 80), folded under the run so evidence stays secondary. */
export function RunTrace({ run, open = false }) {
  const { t } = usePanel()
  const trace = Array.isArray(run?.trace) ? run.trace.filter(event => event && typeof event === 'object') : []
  if (!trace.length) return null
  const shown = trace.slice(-TRACE_LIMIT)
  const omitted = trace.length - shown.length
  // The title counts every event and names the omitted tail instead of silently rendering "the last 80" (audit P3).
  const summary = omitted > 0
    ? pt(t, 'ticket.traceCountOmitted', { count: trace.length, shown: shown.length })
    : pt(t, 'ticket.traceCount', { count: trace.length })
  return <TicketLazyFolded summary={summary} defaultOpen={open}>
    <ol className="sa-timeline">{shown.map((event, index) => {
      const kind = TRACE_KINDS[event.type] ?? { icon: 'circle', state: 'idle', labelKey: 'ticket.traceAssistant' }
      const full = typeof event.summary === 'string' ? event.summary : ''
      // A clipped summary says so and keeps the full text reachable on hover/focus (audit P3).
      const text = full.length > 300 ? `${full.slice(0, 300)}…` : full
      return <li key={index} className="sa-event">
        <div className="sa-event-actor">
          <StatusIcon state={kind.state} size={13} spin={false} />
          {typeof event.at === 'string' && event.at ? <TicketStamp at={event.at} /> : null}
          <span>{pt(t, kind.labelKey)}</span>
          {event.name ? <span className="sa-mono sa-hint">{String(event.name)}</span> : null}
        </div>
        {text ? <p className="sa-event-text" title={full.length > 300 ? full : undefined}>{text}</p> : null}
      </li>
    })}</ol>
  </TicketLazyFolded>
}

/** P1-2: the handoff an executor leaves behind (what is done, what comes next), folded under its run. */
export function RunHandoff({ run }) {
  const { t } = usePanel()
  const handoff = run?.handoff
  const summary = typeof handoff?.summary === 'string' ? handoff.summary.trim() : ''
  const nextAction = typeof handoff?.nextAction === 'string' ? handoff.nextAction.trim() : ''
  const changed = Array.isArray(handoff?.changedPaths) ? handoff.changedPaths.filter(path => typeof path === 'string') : []
  if (!summary && !nextAction && !changed.length) return null
  return <Folded summary={pt(t, 'detail.handoff')}>
    {summary ? <WorkerReportBody text={summary} /> : null}
    {changed.length ? <p className="sa-hint"><span className="sa-mono">{changed.join(' · ')}</span></p> : null}
    {nextAction ? <p className="sa-hint">{pt(t, 'detail.handoffNext', { next: nextAction })}</p> : null}
  </Folded>
}

/**
 * What the person taking over this Ticket can do next, derived only from what the Ticket and its latest run recorded —
 * never an action the page does not offer. A run's own `nextAction` wins when it left one (`TicketHandoffCard`); this is
 * the fallback for a Ticket whose last run left no handover at all.
 */
export function handoffIsReport(ticket, latest, routeSelection) {
  const deliverableOf = value => value && typeof value === 'object' ? value.deliverable : undefined
  return deliverableOf(ticket?.route) === 'report'
    || deliverableOf(ticket?.routeSelection) === 'report'
    || deliverableOf(latest?.route) === 'report'
    || deliverableOf(routeSelection) === 'report'
}

/**
 * @param {any} t @param {any} ticket @param {any} latest
 */
export function handoffNextStep(t, ticket, latest, routeSelection) {
  const status = typeof ticket?.status === 'string' ? ticket.status : ''
  if (['queued', 'preparing', 'working'].includes(status)) return pt(t, 'detail.handoffNextWait')
  if (status === 'awaiting-answer') return pt(t, 'detail.handoffNextAnswer')
  if (status === 'gate-blocked') return pt(t, 'detail.handoffNextGate')
  const interrupted = latest?.status === 'interrupted' || latest?.status === 'stopped'
  if (interrupted) return pt(t, latest?.interruption?.canResume === false ? 'detail.handoffNextRerun' : 'detail.handoffNextResume')
  if (status === 'failed') return pt(t, 'detail.handoffNextRetry')
  if (['ready', 'gates-passed'].includes(status)) {
    return pt(t, handoffIsReport(ticket, latest, routeSelection) ? 'detail.handoffNextReportReady' : 'detail.handoffNextPublish')
  }
  const acceptance = ticketAcceptanceOf(ticket)
  if (acceptance.state === 'pending') return pt(t, 'detail.handoffNextAccept')
  if (acceptance.state === 'accepted') return pt(t, 'detail.handoffNextAccepted')
  if (['dismissed', 'closed'].includes(status)) return pt(t, 'detail.handoffNextEnded')
  return pt(t, 'detail.handoffNextIdle')
}

/**
 * The section that carries the next step's action, when the page renders one: the same destinations the open items
 * use, so the sentence and the link cannot disagree. Empty means the action lives in the header (publish) or there is
 * nothing to do.
 * @param {any} ticket @param {any} latest
 */
export function handoffNextJump(ticket, latest) {
  const status = typeof ticket?.status === 'string' ? ticket.status : ''
  if (status === 'awaiting-answer') return 'sa-answer'
  if (status === 'gate-blocked') return 'sa-ticket-gates'
  if (latest?.status === 'interrupted' || latest?.status === 'stopped') return 'sa-ticket-runs'
  if (status === 'failed') return 'sa-ticket-runs'
  return ''
}

/**
 * What is still open on this Ticket, newest evidence first: each item names a wait that a person owns and, when the page
 * can act on it, the section where the action lives. Empty means nothing recorded is waiting (not that everything is
 * known) — the card prints that distinction instead of an empty list.
 * @param {any} t @param {any} ticket @param {any} latest
 */
export function handoffOpenItems(t, ticket, latest) {
  const items = []
  const status = typeof ticket?.status === 'string' ? ticket.status : ''
  if (status === 'awaiting-answer') items.push({ key: 'answer', text: pt(t, 'detail.handoffOpenAnswer'), jump: 'sa-answer' })
  if (status === 'gate-blocked') items.push({ key: 'gate', text: pt(t, 'detail.handoffOpenGate'), jump: 'sa-ticket-gates' })
  if (latest?.status === 'failed') items.push({ key: 'failed', text: pt(t, 'detail.handoffOpenFailed'), jump: 'sa-ticket-runs' })
  if ((latest?.status === 'interrupted' || latest?.status === 'stopped') && latest?.interruption?.canResume === false) {
    items.push({ key: 'exit', text: pt(t, 'detail.handoffOpenUnknownExit') })
  }
  if (status === 'workflow-held') items.push({ key: 'held', text: pt(t, 'detail.handoffOpenHeld') })
  // Sign-off is reached through the header's one 去验收 action (and the acceptance section itself); printing a jump
  // here too turned one destination into four controls on the same screen.
  if (ticketAcceptanceOf(ticket).state === 'pending') items.push({ key: 'accept', text: pt(t, 'detail.acceptLinePending') })
  return items
}

const HANDOFF_SUMMARY_LENGTH = 240

/**
 * One readable line from a run's handover summary for the card: the worker writes markdown, and a card that prints `##`
 * and `**` reads as a raw dump. The first prose line carries the meaning; the headings and list bullets above it do not.
 * @param {string} text
 */
export function handoffExcerpt(text) {
  const structured = parseStructuredReport(text)
  if (structured) return structuredSummaryText(structured) || '结构化报告'
  const lines = String(text ?? '').split('\n').map(line => line.trim()).filter(Boolean)
  const prose = lines.find(line => !/^#{1,6}\s/.test(line) && !/^[-*]\s*$/.test(line)) ?? lines[0] ?? ''
  return prose.replace(/^#{1,6}\s*/, '').replace(/^[-*]\s+/, '').replace(/\*\*/g, '').replace(/`/g, '').trim()
}

const REPORT_STRING_LABELS = {
  scope: 'report.scope', summary: 'report.summary', title: 'report.summary', objective: 'report.objective',
  conclusion: 'report.conclusion', nextAction: 'report.nextAction', next: 'report.nextAction',
}
const REPORT_LIST_LABELS = {
  acIds: 'report.acIds', acs: 'report.acIds', flows: 'report.flows', states: 'report.states', copy: 'report.copy',
  accessibility: 'report.accessibility', changedFiles: 'report.changedFiles', changedPaths: 'report.changedFiles',
  verification: 'report.verification', tests: 'report.verification', gates: 'report.verification',
  risks: 'report.risks', findings: 'report.risks',
}
const reportItemText = item => {
  if (item === null || item === undefined) return ''
  if (typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean') return String(item)
  if (Array.isArray(item)) return item.map(reportItemText).filter(Boolean).join(' · ')
  if (typeof item === 'object') {
    const head = item.id ?? item.key ?? item.name ?? item.title ?? item.step ?? item.file ?? item.path ?? ''
    const body = item.label ?? item.summary ?? item.description ?? item.detail ?? item.result ?? item.message
      ?? item.action ?? item.command ?? item.text ?? item.value ?? ''
    const extra = item.steps ? `（${Array.isArray(item.steps) ? item.steps.map(reportItemText).join(' → ') : reportItemText(item.steps)}）` : ''
    const ac = Array.isArray(item.acIds) && item.acIds.length ? ` [${item.acIds.join(', ')}]` : ''
    const text = [head, body].filter(Boolean).join('：')
    return text ? `${text}${extra}${ac}` : JSON.stringify(item)
  }
  return String(item)
}

/**
 * Readable rendering of a parsed worker JSON report: known fields get human labels and layout, unknown fields fall
 * through as key/value rows, and the complete JSON stays available under 查看原始数据 with a copy action.
 */
export function StructuredReportView({ value, raw }) {
  const { t } = usePanel()
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    const text = raw ?? JSON.stringify(value, null, 2)
    return <Folded summary={pt(t, 'report.raw')}>
      <div className="sa-actions"><CopyButton value={text} label={pt(t, 'report.copyRaw')} /></div>
      <pre className="sa-report-raw">{text}</pre>
    </Folded>
  }
  const used = new Set()
  const rows = []
  for (const [key, labelKey] of Object.entries(REPORT_STRING_LABELS)) {
    const text = value[key]
    if (typeof text === 'string' && text.trim()) {
      used.add(key)
      rows.push([pt(t, labelKey), text])
    }
  }
  const lists = []
  for (const [key, labelKey] of Object.entries(REPORT_LIST_LABELS)) {
    const list = value[key]
    if (list === undefined || list === null) continue
    used.add(key)
    const entries = Array.isArray(list) ? list : [list]
    if (!entries.length) continue
    lists.push(<div key={key} className="sa-report-field">
      <p className="sa-hint">{pt(t, labelKey)}</p>
      {entries.every(entry => typeof entry === 'string' || typeof entry === 'number') && ['acIds', 'acs', 'states', 'changedFiles', 'changedPaths'].includes(key)
        ? <div className="sa-report-chips">{entries.map((entry, index) => <span key={index}
          className={['changedFiles', 'changedPaths'].includes(key) ? 'sa-tag sa-mono' : 'sa-tag'}>{String(entry)}</span>)}</div>
        : <ul className="sa-list">{entries.map((entry, index) => <li key={index} className="sa-row">
          <div className="sa-row-main"><div className="sa-event-text">{reportItemText(entry)}</div></div>
        </li>)}</ul>}
    </div>)
  }
  const others = Object.entries(value).filter(([key, val]) => !used.has(key)
    && !['id', 'status', 'version', 'kind', 'type'].includes(key) && val !== undefined)
  const otherRows = others.map(([key, val]) => [key,
    typeof val === 'string' ? val : Array.isArray(val) ? val.map(reportItemText).join('; ') : JSON.stringify(val)])
  return <div className="sa-report-view">
    {rows.length ? <KeyValues rows={rows} /> : null}
    {lists}
    {otherRows.length ? <Folded summary={pt(t, 'report.other')}><KeyValues rows={otherRows} /></Folded> : null}
    <Folded summary={pt(t, 'report.raw')}>
      <div className="sa-actions"><CopyButton value={raw ?? JSON.stringify(value, null, 2)} label={pt(t, 'report.copyRaw')} /></div>
      <pre className="sa-report-raw">{raw ?? JSON.stringify(value, null, 2)}</pre>
    </Folded>
  </div>
}

/** Render a worker text report: structured JSON gets the readable view, Markdown stays Markdown. */
export function WorkerReportBody({ text }) {
  const { t } = usePanel()
  const structured = parseStructuredReport(text)
  if (!structured) return <MarkdownLite text={String(text ?? '')} />
  return <div className="sa-report-body">
    <p className="sa-event-text">{structuredSummaryText(structured)}</p>
    <Folded summary={pt(t, 'report.structured')}>
      <StructuredReportView value={structured} raw={String(text ?? '')} />
    </Folded>
  </div>
}

/**
 * The handover card: one glance for the person who takes this Ticket over (docs/handoff.md §面板中的任务交接). It
 * composes facts the page already loaded — the goal served, the contract it was dispatched under, the run chain, the
 * frozen candidate, what the latest run finished, what is still open and what can be done next — and each fact keeps the
 * link that proves it. Nothing is invented: an absent fact reads as a stated gap, never as a guess.
 * @param {{ ticket: any, runs?: any[], decision?: any, routeSelection?: any, onOpenRun?: (runId: string) => void,
 *   onReviewCandidate?: (run: any) => void, onJump?: (id: string) => void }} props
 */
export function TicketHandoffCard({ ticket, runs, decision, routeSelection, onOpenRun, onReviewCandidate, onJump }) {
  const { t, navigate } = usePanel()
  const [summaryExpanded, setSummaryExpanded] = useState(false)
  const [changedExpanded, setChangedExpanded] = useState(false)
  const latest = latestRunFor(ticket, runs)
  const handoff = latest?.handoff && typeof latest.handoff === 'object' ? latest.handoff : undefined
  const summary = typeof handoff?.summary === 'string' ? handoff.summary.trim() : ''
  const recordedNext = typeof handoff?.nextAction === 'string' ? handoff.nextAction.trim() : ''
  const changed = Array.isArray(handoff?.changedPaths) ? handoff.changedPaths.filter(path => typeof path === 'string') : []
  const report = handoffIsReport(ticket, latest, routeSelection)
  const candidate = latest?.candidate?.commit && !latest.candidate.error ? latest.candidate : undefined
  const previous = latest?.previousRunId && latest.previousRunId !== latest.id ? String(latest.previousRunId) : ''
  const open = handoffOpenItems(t, ticket, latest)
  const nextJump = handoffNextJump(ticket, latest)
  const links = ticket?.links && typeof ticket.links === 'object' ? ticket.links : {}
  const verification = links.verification && typeof links.verification === 'object' ? links.verification : {}
  const gateView = latestGatesOf({ ...ticket, runs: Array.isArray(runs) ? runs : ticket?.runs })
  const parkedGate = ticket?.pendingGate ?? gateView.run?.pendingGate
  const gates = gateView.gates
  const rows = []
  if (ticket?.goalId) {
    rows.push([pt(t, 'ticket.goalTitle'), <>
      <Button variant="ghost" size="sm" title={String(ticket.goalId)}
        onClick={() => navigate({ page: 'cockpit', goal: ticket.goalId })}>
        {String(ticket.goalTitle || ticket.goalId)}
      </Button>
      {ticket.goalTitle ? <> <span className="sa-hint sa-mono">{String(ticket.goalId)}</span></> : null}
    </>])
  }
  const contract = [ticket?.scope, decision?.policyVersion, decision?.strength ? pt(t, `strength.${decision.strength}`) : '']
    .filter(Boolean)
  rows.push([pt(t, 'detail.handoffContract'), contract.length ? contract.join(' · ') : '—'])
  if (latest) {
    // The run's own status wording, exactly what the run row under 运行记录 prints — not the Ticket's.
    const runLabel = runView(t, latest).label
    const stop = runStopLabel(t, latest)
    // Plain inline text, not a nested flex row: a value cell wraps a flex box down to its narrowest item and the run id
    // then breaks one character per line (ui review, 任务交接卡).
    rows.push([pt(t, 'detail.handoffRun'), <>
      {runLabel}{' · '}
      <button type="button" className="sa-textlink sa-mono" title={latest.id}
        onClick={() => (onOpenRun ? onOpenRun(latest.id) : onJump?.('sa-ticket-runs'))}>{liveShortId(latest.id, 10)}</button>
      {stop ? <> <span className="sa-hint">{stop.label}</span></> : null}
    </>])
  }
  const packageRef = ticket?.handoffPackageRef ?? ticket?.handoffCard?.packageRef ?? latest?.handoffPackageRef ?? handoff?.packageRef
  const legacyHandoff = !packageRef?.packageId && Boolean(ticket?.handoffCard || latest?.handoff || handoff?.from || latest?.handoffPackageRef)
  if (packageRef?.packageId || legacyHandoff) {
    rows.push([pt(t, 'detail.handoffPackage'),
      <HandoffPackageView packageRef={packageRef} legacy={legacyHandoff} />])
  }
  if (ticket?.bridgePackage || ticket?.bridgeUnenforced || ticket?.goalId) {
    rows.push([pt(t, 'bridge.title'),
      <BridgeView goalId={ticket?.goalId ?? ticket?.goal?.id ?? ''} packageInfo={ticket?.bridgePackage ?? null} showHandoff />])
  }
  if (candidate) {
    rows.push([pt(t, 'detail.handoffCandidate'), <>
      {onReviewCandidate
        // The same exact-candidate diff the run row opens: the card names the frozen candidate, so it must reach it
        // without making the reader find the run again (docs/handoff.md §面板中的任务交接).
        ? <button type="button" className="sa-textlink sa-mono" title={pt(t, 'ticket.diffCandidateOpen')}
          onClick={() => onReviewCandidate(latest)}>{liveShortId(candidate.commit, 10)}</button>
        : <span className="sa-mono">{liveShortId(candidate.commit, 10)}</span>}
      {candidate.files != null ? <> <span className="sa-hint">{pt(t, 'detail.handoffFiles', { count: String(candidate.files) })}</span></> : null}
    </>])
  } else if (report) {
    rows.push([pt(t, 'detail.handoffDelivery'), pt(t, 'detail.handoffReportDelivery')])
  } else {
    rows.push([pt(t, 'detail.handoffCandidate'), pt(t, 'detail.handoffNoCandidate')])
  }
  if (parkedGate || gates.length) {
    const passed = gates.filter(gate => gate.exitCode === 0 && !gate.timedOut).length
    const failed = gates.length - passed
    const label = parkedGate
      ? pt(t, 'detail.handoffGatePending', { name: ticketGateLabel(t, parkedGate.name) })
      : failed
        ? pt(t, 'detail.handoffGateSummaryFailed', { passed, total: gates.length, failed })
        : pt(t, 'detail.handoffGateSummary', { passed, total: gates.length })
    rows.push([pt(t, 'detail.handoffGate'), <>
      {label}
      {onJump ? <> <button type="button" className="sa-textlink"
        onClick={() => onJump('sa-ticket-gates')}>{pt(t, 'detail.handoffGateLink')}</button></> : null}
    </>])
  }
  // The acceptance evidence the handoff reader is about to judge: merge, UAT reachability and whether the build moved.
  // The full cards stay under 验收; this only names what exists so the link is worth following.
  const evidence = []
  if (verification.merged === true || links.mergeRequest?.state === 'merged') evidence.push(pt(t, 'ticket.mergedYes'))
  const uat = verification.uat && typeof verification.uat === 'object' ? verification.uat : undefined
  if (uat) {
    const uatDetail = uat.ok ? uat.status : uat.error
    evidence.push(`${uat.ok ? '✓' : '✗'} ${pt(t, uat.ok ? 'ticket.uatReachable' : 'ticket.uatUnreachable')}${uatDetail ? ` · ${uatDetail}` : ''}`)
  }
  if (verification.changed === true) evidence.push(pt(t, 'detail.handoffEvidenceChanged'))
  else if (verification.changed === false) evidence.push(pt(t, 'detail.handoffEvidenceSame'))
  if (evidence.length) {
    rows.push([pt(t, 'detail.handoffEvidence'), evidence.join(' · ')])
  }
  const mr = links.mergeRequest
  const mrUrl = safeHttpUrl(mr?.webUrl)
  const mrLabel = mr?.iid ? `MR #${mr.iid}` : ''
  if (mrLabel) rows.push([pt(t, 'detail.handoffDelivery'),
    mrUrl ? <ExternalLink href={mrUrl}>{mrLabel}</ExternalLink> : <span className="sa-mono">{mrLabel}</span>])
  if (previous) {
    rows.push([pt(t, 'detail.handoffPrevRunLabel'), onOpenRun
      ? <button type="button" className="sa-textlink sa-mono" title={previous}
        onClick={() => onOpenRun(previous)}>{previous}</button>
      : <span className="sa-mono">{previous}</span>])
  }
  // A finished Ticket's next step is "nothing is waiting", not the sentence its last run left behind: the run recorded
  // that line when it handed off, and the Ticket has moved on since (folded handoff on the run keeps the original).
  const settled = ['accepted', 'merged', 'deployed', 'dismissed', 'closed'].includes(String(ticket?.status ?? ''))
    || ticketAcceptanceOf(ticket).state === 'accepted'
  const reportReady = report && ['ready', 'gates-passed'].includes(String(ticket?.status ?? ''))
  const nextText = (!settled && !reportReady && recordedNext) || handoffNextStep(t, ticket, latest, routeSelection)
  const excerpt = handoffExcerpt(summary)
  const structuredSummary = parseStructuredReport(summary)
  const longSummary = summary.length > HANDOFF_SUMMARY_LENGTH || excerpt.length > HANDOFF_SUMMARY_LENGTH
  return <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--sa-sp-12)' }}>
    <div>
      <p className="sa-hint">{pt(t, 'detail.handoffCompleted')}</p>
      {summary && structuredSummary
        ? <>
          <p id="sa-handoff-summary" className="sa-event-text">{excerpt}</p>
          <Folded summary={pt(t, 'report.structured')}>
            <StructuredReportView value={structuredSummary} raw={summary} />
          </Folded>
        </>
        : summary
        ? <>
          {longSummary && summaryExpanded
            ? <div id="sa-handoff-summary-full" className="sa-event-text"><MarkdownLite text={summary} /></div>
            : <p id="sa-handoff-summary" className="sa-event-text">
              {longSummary
                ? `${excerpt.slice(0, HANDOFF_SUMMARY_LENGTH)}${excerpt.length > HANDOFF_SUMMARY_LENGTH ? '…' : ''}`
                : excerpt}
            </p>}
          {longSummary ? <Button variant="ghost" size="sm" aria-expanded={summaryExpanded}
            aria-controls={summaryExpanded ? 'sa-handoff-summary-full' : 'sa-handoff-summary'}
            onClick={() => setSummaryExpanded(value => !value)}>
            {pt(t, summaryExpanded ? 'detail.handoffSummaryCollapse' : 'detail.handoffSummaryExpand')}
          </Button> : null}
        </>
        : <p className="sa-hint">{pt(t, 'detail.handoffNoSummary')}</p>}
      {changed.length
        ? <>
          <Button variant="ghost" size="sm" aria-expanded={changedExpanded} aria-controls="sa-handoff-changed-paths"
            onClick={() => setChangedExpanded(value => !value)}>
            {pt(t, 'detail.handoffChangedFiles', { count: String(changed.length) })}
          </Button>
          {changedExpanded
            ? <ul id="sa-handoff-changed-paths" className="sa-list">{changed.map((path, index) => <li
              key={`${path}-${index}`} className="sa-row">
              <span className="sa-mono">{path}</span>
            </li>)}</ul>
            : null}
        </>
        : report ? <p className="sa-hint">{pt(t, 'detail.handoffNoChangedReport')}</p> : null}
    </div>
    <div>
      <p className="sa-hint">{pt(t, 'detail.handoffOpen')}</p>
      {open.length
        ? <ul className="sa-list">{open.map(item => <li key={item.key} className="sa-row">
          <div className="sa-row-main"><div className="sa-row-title">
            {item.jump && onJump
              ? <button type="button" className="sa-textlink" onClick={() => onJump(item.jump)}>{item.text}</button>
              : <span>{item.text}</span>}
          </div></div>
        </li>)}</ul>
        : <p className="sa-hint">{pt(t, 'detail.handoffOpenNone')}</p>}
    </div>
    <div>
      <p className="sa-hint">{pt(t, 'detail.handoffNextStep')}</p>
      <p>{nextText}{nextJump && onJump
        ? <> <button type="button" className="sa-textlink" onClick={() => onJump(nextJump)}>
          {pt(t, 'detail.handoffNextGo')}</button></>
        : null}</p>
    </div>
    <Folded summary={pt(t, 'detail.handoffTechnical')}>
      <KeyValues rows={rows} />
    </Folded>
  </div>
}

/** P1-4: the worker's own report (progress / artifacts / verify). A parked question is handled by the answer banner. */
export function RunReport({ run }) {
  const { t } = usePanel()
  const report = run?.report
  if (!report || typeof report !== 'object') return null
  const progress = Array.isArray(report.progress) ? report.progress.filter(entry => entry && typeof entry === 'object') : []
  const artifacts = Array.isArray(report.artifacts) ? report.artifacts.filter(entry => entry && typeof entry === 'object') : []
  const verify = Array.isArray(report.verify) ? report.verify.filter(entry => entry && typeof entry === 'object') : []
  if (!progress.length && !artifacts.length && !verify.length) return null
  return <Folded summary={pt(t, 'detail.report')}>
    {progress.length
      ? <div>
        <p className="sa-hint">{pt(t, 'detail.reportProgress', { count: progress.length })}</p>
        <ul className="sa-list">{progress.map((entry, index) => <li key={index} className="sa-row">
          <div className="sa-row-main">
            <div className="sa-row-title"><span>{String(entry.text ?? '')}</span></div>
            {entry.at ? <div className="sa-row-meta"><TicketStamp at={entry.at} /></div> : null}
          </div>
        </li>)}</ul>
      </div>
      : null}
    {artifacts.length
      ? <div>
        <p className="sa-hint">{pt(t, 'detail.reportArtifacts', { count: artifacts.length })}</p>
        <ul className="sa-list">{artifacts.map((entry, index) => <li key={index} className="sa-row">
          <div className="sa-row-main">
            <div className="sa-row-title"><span className="sa-mono">{String(entry.path ?? '')}</span></div>
            {entry.note ? <div className="sa-row-meta"><span className="sa-hint">{String(entry.note)}</span></div> : null}
          </div>
        </li>)}</ul>
      </div>
      : null}
    {verify.length
      ? <div>
        <p className="sa-hint">{pt(t, 'detail.reportVerify', { count: verify.length })}</p>
        <ul className="sa-list">{verify.map((entry, index) => <li key={index} className="sa-row">
          <div className="sa-row-main">
            <div className="sa-row-title"><span>{String(entry.name ?? '')}</span></div>
            <div className="sa-row-meta">
              {entry.command ? <span className="sa-mono">{String(entry.command)}</span> : null}
              {entry.expectedOutput
                ? <span className="sa-hint">{pt(t, 'detail.reportExpected', { text: String(entry.expectedOutput) })}</span>
                : null}
            </div>
          </div>
        </li>)}</ul>
      </div>
      : null}
  </Folded>
}

/** P2-2: gate failure policy labels (contract §1.1); a missing field always means `manual`. */
export const GATE_ONFAIL_KEYS = { auto_repair: 'gate.onFailAutoRepair', manual: 'gate.onFailManual' }
export const gateOnFail = value => (value === 'auto_repair' ? 'auto_repair' : 'manual')
/** The acceptance record already carries each gate's policy on its plan/checks; the run gate entry may too. */
export function gateOnFailOf(gate, record) {
  const direct = gate?.onFail
  if (direct === 'auto_repair' || direct === 'manual') return direct
  const round = latestAcceptanceRound(record)
  const entries = [...(Array.isArray(round?.checks) ? round.checks : []), ...(Array.isArray(round?.plan) ? round.plan : [])]
  const entry = entries.find(item => item && (item.id === gate?.name || item.name === gate?.name))
  return gateOnFail(entry?.onFail)
}
/** Repair status → label key/tone (run.repair and round.repair share the vocabulary). */
export const REPAIR_STATUS_KEYS = { succeeded: 'detail.repairSucceeded', failed: 'detail.repairFailed', exhausted: 'detail.repairExhausted' }
export const REPAIR_STATUS_TONE = { succeeded: 'success', failed: 'danger', exhausted: 'warning' }
export const repairLabel = (t, repair) => {
  const status = String(repair?.status ?? '')
  const key = REPAIR_STATUS_KEYS[status]
  return key ? pt(t, key) : String(status || '')
}

/**
 * P2-2 gate results — the one place a Ticket's gates are read: every gate the run recorded (outcome, exit code,
 * timeout, failure policy), each gate's raw output from the acceptance round, and the round itself (status, automatic
 * repair, the person's last decision). The acceptance record used to print the same checks a second time in its own
 * card, so the page said everything twice and the raw output sat away from the result it belongs to.
 */
export function TicketGateResults({ ticket, record }) {
  const { t } = usePanel()
  const { run, gates } = latestGatesOf(ticket)
  const round = latestAcceptanceRound(record)
  const checks = Array.isArray(round?.checks) ? round.checks.filter(check => check && typeof check === 'object') : []
  // A check whose gate the run did not record (a verification-only round) still gets a row: an acceptance check is a
  // gate result. Without this, the record-only case would have nowhere to show it after the card was removed.
  const orphans = checks.filter(check => !gates.some(gate => gate.name === check.name || gate.name === check.id))
  // The parked gate is not in run.gates yet (only finished gates are recorded there), so without this the section
  // would say "还没有闸门结果" while the banner above reports a failed gate (T4). Both read the same pendingGate.
  const pending = ticket?.pendingGate
    ?? run?.pendingGate
    ?? (Array.isArray(ticket?.runs) ? ticket.runs.find(entry => entry?.pendingGate)?.pendingGate : undefined)
  if (!gates.length && !pending && !orphans.length) return <Hint>{pt(t, 'gate.none')}</Hint>
  const checkOf = gate => checks.find(check => check.name === gate.name || check.id === gate.name)
  const rows = gates.map(gate => {
    const ok = gate.exitCode === 0 && !gate.timedOut
    return { name: gate.name, state: ok ? 'done' : 'error', tone: ok ? 'success' : 'danger',
      label: pt(t, ok ? 'gate.passed' : 'gate.failed'), exitCode: gate.exitCode, timedOut: gate.timedOut,
      policy: gateOnFailOf(gate, record), check: checkOf(gate) }
  }).concat(orphans.map(check => {
    const checkStatus = String(check.status ?? '')
    return { name: check.name ?? check.id, state: ACCEPTANCE_CHECK_STATE[checkStatus] ?? 'idle',
      tone: ACCEPTANCE_CHECK_TONE[checkStatus] ?? 'outline',
      label: pt(t, ACCEPTANCE_CHECK_KEYS[checkStatus] ?? 'detail.acceptCheck.pending'),
      exitCode: check.exitCode, timedOut: check.timedOut, policy: gateOnFailOf(check, record), check }
  }))
  const policies = rows.map(row => row.policy)
  const sharedPolicy = policies.length && policies.every(policy => policy === policies[0]) ? policies[0] : undefined
  const repair = round?.repair && typeof round.repair === 'object' ? round.repair : undefined
  const decision = round?.userDecision && typeof round.userDecision === 'object' ? round.userDecision : undefined
  const intents = Array.isArray(decision?.intents) ? decision.intents.filter(intent => typeof intent === 'string') : []
  const status = String(record?.status ?? '')
  return <>
    {/* The round header: what was verified, in which round, how it ended, and whether repairing it took extra rounds. */}
    {record
      ? <div className="sa-actions" style={{ flexWrap: 'wrap', marginBottom: 'var(--sa-sp-8)' }}>
        <Tag tone={ACCEPTANCE_TONE[status] ?? 'outline'}>{acceptanceStatusLabel(t, status)}</Tag>
        {round ? <span className="sa-hint">
          {pt(t, 'detail.acceptRound', { round: round.roundIndex ?? '—', status: acceptanceStatusLabel(t, round.status) })}
        </span> : null}
        {repair && repair.status && repair.status !== 'none'
          ? <Tag tone={REPAIR_STATUS_TONE[String(repair.status)] ?? 'outline'} title={pt(t, 'detail.repairRunHint')}>
            {`${pt(t, 'detail.repairRun', { attempts: Number(repair.attempts) || 0, max: Number(repair.max) || 0 })} · ${repairLabel(t, repair)}`}
          </Tag>
          : null}
      </div>
      : null}
    {record?.requirement ? <p className="sa-hint">{pt(t, 'detail.acceptRequirement', { text: String(record.requirement) })}</p> : null}
    <ul className="sa-list">
      {pending
        ? <li className="sa-row">
          <StatusIcon state="error" size={14} spin={false} />
          <div className="sa-row-main">
            <div className="sa-row-title">
              <span>{ticketGateLabel(t, pending.name)}</span>
              <Tag tone="warning">{pt(t, 'detail.gatePendingTag')}</Tag>
            </div>
          </div>
        </li>
        : null}
      {rows.map((row, index) => {
        const check = row.check
        const outputTail = typeof check?.outputTail === 'string' ? check.outputTail : ''
        const note = check?.note ? String(check.note) : ''
        return <li key={`${row.name ?? 'gate'}-${index}`} className="sa-row">
          <StatusIcon state={row.state} size={14} spin={false} />
          <div className="sa-row-main">
            <div className="sa-row-title">
              <span>{ticketGateLabel(t, row.name)}</span>
              <Tag tone={row.tone}>{row.label}</Tag>
              {/* The failure policy is one fact about the Ticket's gates, so it is said once under the list; only a
                  mixed set needs a tag per gate to tell them apart (T13). */}
              {sharedPolicy ? null : <Tag tone={row.policy === 'auto_repair' ? 'info' : 'outline'}
                title={pt(t, row.policy === 'auto_repair' ? 'gate.onFailHintAutoRepair' : 'gate.onFailHintManual')}>
                {pt(t, GATE_ONFAIL_KEYS[row.policy])}
              </Tag>}
              {Number.isFinite(row.exitCode) ? <span className="sa-mono sa-hint">{pt(t, 'gate.exitCode', { code: row.exitCode })}</span> : null}
              {row.timedOut ? <Tag tone="warning">{pt(t, 'runStop.timeout')}</Tag> : null}
            </div>
            {note ? <div className="sa-row-meta"><span className="sa-hint">{note}</span></div> : null}
            {outputTail
              ? <Folded summary={pt(t, 'detail.acceptCheckOutput')}>
                <div className="sa-actions"><CopyButton value={outputTail} /></div>
                <pre className="sa-pre">{outputTail}</pre>
              </Folded>
              : null}
          </div>
        </li>
      })}
    </ul>
    {rows.length
      ? <p className="sa-hint">{sharedPolicy
        ? pt(t, 'detail.gatePolicy', { policy: pt(t, GATE_ONFAIL_KEYS[sharedPolicy]) })
        : pt(t, 'detail.gatePolicyMixed')}</p>
      : null}
    {decision
      ? <div className="sa-actions" style={{ flexWrap: 'wrap', marginTop: 'var(--sa-sp-8)' }}>
        <Tag tone={decision.decision === 'rejected' ? 'danger' : 'success'}>
          {pt(t, `detail.userDecision.${decision.decision === 'rejected' ? 'rejected' : decision.decision === 'overridden' ? 'overridden' : 'accepted'}`)}
        </Tag>
        {decision.at ? <TicketStamp at={decision.at} /> : null}
        {decision.note ? <span className="sa-hint">{String(decision.note)}</span> : null}
        {intents.length
          ? <span className="sa-hint">
            {`${pt(t, 'detail.acceptIntents')}：${intents.map(intent => pt(t, ACCEPTANCE_INTENT_KEYS[intent] ?? intent)).join('、')}`}
          </span>
          : null}
      </div>
      : null}
  </>
}

/** Acceptance record status → label key (P1-3). Unknown values stay visible instead of being hidden. */
export const ACCEPTANCE_STATUS_KEYS = { unverified: 'detail.acceptStatus.unverified', verifying: 'detail.acceptStatus.verifying',
  delivered: 'detail.acceptStatus.delivered', accepted: 'detail.acceptStatus.accepted',
  rejected: 'detail.acceptStatus.rejected', closed: 'detail.acceptStatus.closed', errored: 'detail.acceptStatus.errored' }
export const ACCEPTANCE_TONE = { unverified: 'outline', verifying: 'info', delivered: 'success', accepted: 'success',
  rejected: 'danger', closed: 'neutral', errored: 'danger' }
export const ACCEPTANCE_CHECK_KEYS = { pending: 'detail.acceptCheck.pending', passed: 'detail.acceptCheck.passed',
  failed: 'detail.acceptCheck.failed', errored: 'detail.acceptCheck.errored', skipped: 'detail.acceptCheck.skipped' }
export const ACCEPTANCE_CHECK_TONE = { pending: 'outline', passed: 'success', failed: 'danger', errored: 'danger', skipped: 'neutral' }
export const ACCEPTANCE_CHECK_STATE = { pending: 'ongoing', passed: 'done', failed: 'error', errored: 'error', skipped: 'idle' }
export const ACCEPTANCE_INTENTS = ['unmet', 'new-idea', 'no-evidence']
export const ACCEPTANCE_INTENT_KEYS = { unmet: 'detail.intentUnmet', 'new-idea': 'detail.intentNewIdea', 'no-evidence': 'detail.intentNoEvidence' }
export const acceptanceStatusLabel = (t, status) => {
  const key = ACCEPTANCE_STATUS_KEYS[String(status ?? '')]
  return key ? pt(t, key) : String(status ?? '—')
}
/** The latest round of an acceptance record; a record without rounds is still shown (status + requirement). */
export function latestAcceptanceRound(record) {
  const rounds = Array.isArray(record?.rounds) ? record.rounds.filter(round => round && typeof round === 'object') : []
  return rounds.length ? rounds[rounds.length - 1] : null
}

/** P1-7 activity row labels; an unknown kind stays raw so a new host event is never swallowed. */
export const ACTIVITY_KIND_KEYS = { created: 'activity.created', status: 'activity.status', trigger: 'activity.trigger',
  run: 'activity.run', gate: 'activity.gate', acceptance: 'activity.acceptance', reply: 'activity.reply',
  dismiss: 'activity.dismiss', comment: 'activity.comment', resume: 'activity.resume', revision: 'activity.revision',
  'run-check': 'activity.runCheck' }
export const ACTIVITY_ICON = { agent: 'robot', system: 'shield', user: 'user' }

/** P1-7: the ticket's own activity stream, newest first; the page shows the latest 20 and says how many remain. */
export function TicketActivities({ activities }) {
  const { t } = usePanel()
  const list = Array.isArray(activities) ? activities.filter(entry => entry && typeof entry === 'object') : []
  const shown = list.slice(0, 20)
  return <>
    <ol className="sa-timeline">{shown.map((entry, index) => {
      const kind = String(entry.kind ?? '')
      const actor = String(entry.actorKind ?? 'system')
      const transition = entry.from || entry.to ? `${entry.from ?? '—'} → ${entry.to ?? '—'}` : ''
      return <li key={entry.id ?? index} className="sa-event">
        <div className="sa-event-actor">
          <Icon name={ACTIVITY_ICON[actor] ?? 'circle'} size={13} />
          {entry.at ? <TicketStamp at={entry.at} /> : null}
          <span>{pt(t, ACTIVITY_KIND_KEYS[kind] ?? kind)}</span>
          {transition ? <span className="sa-hint">{transition}</span> : null}
        </div>
        {entry.detail ? <p className="sa-event-text">{String(entry.detail)}</p> : null}
      </li>
    })}</ol>
    {list.length > shown.length ? <p className="sa-hint">{pt(t, 'ticket.activityMore', { total: list.length, shown: shown.length })}</p> : null}
  </>
}

/** A degraded dispatch is not a footnote: the operator has to see the choice was a fallback (§2.4). */
export const BOT_DEGRADED = { 'pick-unavailable': 'detail.botDegraded.pick-unavailable',
  'pick-failed': 'detail.botDegraded.pick-failed', 'pick-invalid': 'detail.botDegraded.pick-invalid',
  'pick-none': 'detail.botDegraded.pick-none', 'no-candidate': 'detail.botDegraded.no-candidate' }

/**
 * One run's dispatch record (1.5.0 §2.5): the three layers with the layer that hit, the candidates as they stood,
 * what the judge answered and why, and — when the answer was not a pick — the degradation code in plain words.
 * The counterfactual the doc asks for is the candidate list plus the because: what the judge was offered and said.
 */
export function RunBot({ run, choices = [], onRerun }) {
  const { t, notify } = usePanel()
  const [choice, setChoice] = useState('')
  const bot = run?.bot && typeof run.bot === 'object' ? run.bot : undefined
  const dispatch = run?.dispatch && typeof run.dispatch === 'object' ? run.dispatch : undefined
  if(run?.agentIdentity?.instanceId) {
    const {instanceId,roleId,roleVersion,backend,profile}=run.agentIdentity
    return <div className="sa-hint">{[instanceId,roleId,roleVersion && 'v'+roleVersion,profile,backend].filter(Boolean).join(' · ')}</div>
  }
  const id = String(bot?.id ?? dispatch?.picked ?? '')
  if (!id) return null
  const source = String(dispatch?.source ?? bot.source ?? 'default')
  const because = String(dispatch?.because ?? bot.because ?? bot.reason ?? '')
  const candidates = Array.isArray(dispatch?.candidates) ? dispatch.candidates : Array.isArray(bot.candidates) ? bot.candidates : []
  const skipped = Array.isArray(dispatch?.skipped) ? dispatch.skipped : Array.isArray(bot.skipped) ? bot.skipped : []
  const degradedCode = dispatch?.degraded ?? bot.degraded
  const degraded = typeof degradedCode === 'string' && degradedCode
    ? pt(t, BOT_DEGRADED[degradedCode] ?? 'detail.botDegraded.other', { code: degradedCode })
    : ''
  const cacheHit = dispatch?.cacheHit === true || bot.cacheHit === true
  const options = choices.filter(item => typeof item === 'string' && item !== id)
  return <div className="sa-run-bot" data-degraded={degraded ? 'true' : undefined}>
    <p className="sa-row-meta">
      <Tag tone="outline">{pt(t, 'detail.botLabel')}</Tag>
      <span>{id}</span>
      <span className="sa-hint">{source ? pt(t, `detail.botSource.${source}`) : ''}</span>
      {cacheHit ? <Tag tone="quiet">{pt(t, 'detail.dispatchCache')}</Tag> : null}
      {degraded ? <Tag tone="warning" title={pt(t, 'detail.botDegradedHint')}>{degraded}</Tag> : null}
    </p>
    {because ? <p className="sa-hint">{pt(t, 'detail.dispatchBecause', { text: because })}</p> : null}
    <p className="sa-hint">
      {candidates.length
        ? pt(t, 'detail.dispatchCandidates', { ids: candidates.join('、') })
        : pt(t, 'detail.dispatchNoCandidates')}
    </p>
    {skipped.length
      ? <p className="sa-hint">{pt(t, 'detail.dispatchSkipped', {
        list: skipped.map(item => `${item.id}（${item.reason || item.state}）`).join('；') })}</p>
      : null}
    <p className="sa-row-meta">
      {onRerun
        ? <>
          <Select label={pt(t, 'detail.botRerunPick')} value={choice} onChange={setChoice}
            options={[{ value: '', label: pt(t, 'detail.botRerunPick') },
              ...options.map(item => ({ value: item, label: item }))]} />
          <Button size="sm" disabled={!choice} onClick={() => { const picked = choice; setChoice(''); void onRerun(picked) }}>
            {pt(t, 'detail.botRerun')}</Button>
        </>
        : null}
    </p>
  </div>
}

/** Route tag: the work type and the backend that ran this Ticket. 1.4.0 deleted the suggest mode, so there is no
    "would run" state any more — the tag always names what actually executed. */
export function runRouteTag(t, run) {
  const route = run?.route
  if (!route || typeof route !== 'object') return null
  const workType = pt(t, `detail.workType.${route.workType}`)
  const backend = route.execBackend ?? route.backend
  return <Tag tone="outline"
    title={`${pt(t, 'detail.routeReadOnly')} / ${pt(t, 'detail.routeWrite')} · ${route.bot ?? ''}`}>
    {pt(t, 'detail.routeApplied', { backend, workType })}</Tag>
}

/** A CLI run leaves a conversation behind: `claude --resume <id>` is the same Claude Code session, so the run row can
    hand it to a sidebar terminal in the run's worktree and the person gets the real TUI. A DSH run already opens its
    Session, and any other backend has nothing to resume, so both render nothing. The id is checked against what a
    session id can contain because the host puts it on a shell command line; when it is not one, the terminal still
    opens — a fresh `claude` in the worktree is better than a dead control. */
/** "Keep talking to this run's Claude Code session": the run row hands the person to the Sessions page with that
 *  conversation selected, where the chat box continues the very same CLI session.
 *
 *  The button only appears for a run that actually came from the CLI — an in-process DSH worker has a Session the
 *  interface opens instead, and any other backend left nothing to continue. */
export function RunWorkerChat({ run }) {
  const { t, navigate } = usePanel()
  const backend = run?.worker?.backend
  const candidate = typeof run?.worker?.sessionId === 'string' ? run.worker.sessionId.trim() : ''
  const cwd = typeof run?.worktree === 'string' ? run.worktree : ''
  if (backend !== 'claude' || !cwd) return null
  return <Button variant="ghost" size="sm" className="sa-run-chat" title={`${t('openWorkerChatHint')}\n${cwd}`}
    onClick={() => navigate({ page: 'sessions', id: candidate })}>{t('openWorkerChat')}</Button>
}

/** Run records, newest first: status, stop reason, start time, branch/commit and the failure cause in plain words (the raw
    text is on hover; gates live in their own section; a worker trace folds out under its run). */
export function TicketRunRows({ runs, choices = [], focusedRunId, onRerun, onReviewCandidate, onOpenRun }) {
  const { t } = usePanel()
  return <ul className="sa-list">{runs.map(run => {
    const view = runView(t, run)
    const stop = runStopLabel(t, run)
    const trigger = runTriggerLabel(t, run)
    const repair = run?.repair && typeof run.repair === 'object' ? run.repair : undefined
    const repairStatus = String(repair?.status ?? '')
    const commit = typeof run.commit === 'string' ? run.commit : run.commit?.sha
    const failureCause = codedFailure(t, run.error, run.errorI18n)
    const focused = focusedRunId === run.id
    return <li key={run.id} id={`sa-run-${run.id}`} className={focused ? 'sa-row sa-row-focus' : 'sa-row'}
      data-run-focused={focused ? 'true' : undefined} aria-current={focused ? 'true' : undefined}>
      <div className="sa-row-main">
        <div className="sa-row-title">
          <StatusIcon state={view.state} size={14} />
          <span>{view.label}</span>
          {focused ? <Tag tone="outline">{pt(t, 'ticket.runFocused')}</Tag> : null}
          {/* U-09: "恢复" read like a button. The quiet tone plus the trigger label makes it a fact, not a control. */}
          {trigger ? <Tag tone="quiet" title={pt(t, 'runTrigger.hint')}>{trigger}</Tag> : null}
          {runRouteTag(t, run)}
          {stop ? <Tag tone={stop.tone}>{stop.label}</Tag> : null}
          {/* P2-2: only a run that actually attempted repair says so; every other run keeps the row untouched. */}
          {repair && repairStatus !== 'none'
            ? <Tag tone={REPAIR_STATUS_TONE[repairStatus] ?? 'outline'} title={pt(t, 'detail.repairRunHint')}>
              {`${pt(t, 'detail.repairRun', { attempts: Number(repair.attempts) || 0, max: Number(repair.max) || 0 })} · ${repairLabel(t, repair)}`}
            </Tag>
            : null}
          {run.dryRun ? <Tag tone="outline">{pt(t, 'ticket.dryTag')}</Tag> : null}
          {/* The worker picked up the conversation this run is rerunning instead of meeting the repository again. */}
          {typeof run.worker?.resumedFrom === 'string'
            ? <Tag tone="quiet" title={pt(t, 'ticket.resumedHint')}>{pt(t, 'ticket.resumedTag')}</Tag>
            : null}
          {run.startedAt ? <TicketStamp at={run.startedAt} /> : null}
          {/* The run ID is the way into its execution when a DSH Session carried it; a CLI runner has no session this
              UI can open, so that row keeps the copy affordance instead. */}
          {executorSessionId(run) ? <RunSessionLink run={run} /> : <CopyButton value={String(run.id)} label={liveShortId(run.id)} />}
          <RunWorkerChat run={run} />
        </div>
        <div className="sa-row-meta">
          {run.branch ? <span className="sa-mono">{run.branch}</span> : null}
          {commit ? <span className="sa-mono">{liveShortId(commit, 8)}</span> : null}
          {run.previousRunId && onOpenRun
            ? <Button variant="ghost" size="sm" onClick={() => onOpenRun(run.previousRunId)}>
              {pt(t, 'ticket.previousRun', { run: liveShortId(run.previousRunId, 10) })}</Button>
            : null}
          {run.candidate?.commit && onReviewCandidate
            ? <Button variant="ghost" size="sm" onClick={() => onReviewCandidate(run)}>
              {pt(t, 'ticket.diffCandidateOpen')}</Button>
            : null}
          {Array.isArray(run.steps) ? <span className="sa-hint">{pt(t, 'ticket.stepsCount', { count: run.steps.length })}</span> : null}
        </div>
        {failureCause
          ? <Folded summary={pt(t, 'detail.rawError')}>
            <p className="sa-error">{failureCause}</p>
            {run.error ? <p className="sa-hint sa-mono" translate="no">{String(run.error)}</p> : null}
          </Folded>
          : null}
        <RunHandoff run={run} />
        <RunReport run={run} />
        <RunBot run={run} choices={choices} onRerun={onRerun} />
        {/* §13.1: a failed, refused or timed-out run shows its trace directly instead of behind a fold. A successful
            run also carries a stopReason ('done'), so the status family decides, not the mere presence of one. */}
        <RunTrace run={run} open={run.status === 'failed' || RUN_FAILURE_STOP_REASONS.includes(String(run.stopReason))} />
      </div>
    </li>
  })}</ul>
}

/**
 * The worker summary is written by the agent and usually carries its own "## 闸门结果" table. This page renders gate
 * results in their own section, so that block is removed from the change summary; the leading "## 改动内容" heading
 * is dropped too because the section already says it.
 */
export const WORKER_GATE_HEADING = /^#{1,6}\s*(闸门结果|闸门|质量闸门|测试与闸门|gates?)\b/i
export const WORKER_CHANGES_HEADING = /^(改动内容|改动文件|变更内容|变更文件)/i
export function cleanWorkerSummary(text) {
  const lines = String(text ?? '').replace(/\r\n/g, '\n').split('\n')
  const out = []
  let skipping = false
  let skipLevel = 0
  let skippedChangesHeading = false
  for (const line of lines) {
    const heading = /^(#{1,6})\s+(.*)$/.exec(line)
    if (heading) {
      const level = heading.length > 0 ? heading[1].length : 0
      const title = heading[2].trim()
      if (WORKER_GATE_HEADING.test(title) || /^(闸门结果|闸门)/.test(title)) { skipping = true; skipLevel = level; continue }
      if (skipping && level <= skipLevel) skipping = false
      if (skipping) continue
      if (!skippedChangesHeading && WORKER_CHANGES_HEADING.test(title)) { skippedChangesHeading = true; continue }
      out.push(line)
      continue
    }
    if (skipping) {
      // A plain "闸门结果" line without a heading also opens the gate block.
      if (/^\s*闸门结果\s*$/.test(line)) { skipping = true; continue }
      continue
    }
    out.push(line)
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim()
}

/**
 * Changed files (union across runs) and the worker summary of the newest run that wrote one. The summary describes the
 * current worktree, so a revision rerun must replace it — taking the last run in the newest-first list (the old
 * behaviour) kept showing the first round's summary after a rerun.
 */
export function changesOf(runs) {
  const files = []
  const seen = new Set()
  let worker
  let workerRunId
  for (const run of runs) {
    for (const file of Array.isArray(run.changedPaths) ? run.changedPaths : []) {
      if (typeof file !== 'string' || seen.has(file)) continue
      seen.add(file)
      files.push(file)
    }
    if (!worker && run.worker?.text) { worker = run.worker.text; workerRunId = run.id }
  }
  return { files, worker: cleanWorkerSummary(worker), workerRunId }
}

/** One unified-diff line's role; the first character of the line is the whole classification. */
export function diffLineClass(line) {
  if (line.startsWith('diff --git ')) return 'sa-diff-file'
  if (line.startsWith('@@')) return 'sa-diff-hunk'
  if (line.startsWith('+++ ') || line.startsWith('--- ') || line.startsWith('index ')
    || line.startsWith('new file mode') || line.startsWith('deleted file mode') || line.startsWith('similarity index')
    || line.startsWith('rename ') || line.startsWith('\\ No newline')) return 'sa-diff-meta'
  if (line.startsWith('+')) return 'sa-diff-add'
  if (line.startsWith('-')) return 'sa-diff-del'
  return 'sa-diff-ctx'
}

/** The patch itself: one row per line, monospace and horizontally scrollable so indentation keeps meaning. */
export function DiffBody({ text }) {
  const lines = String(text ?? '').replace(/\r\n/g, '\n').split('\n')
  if (lines.length && lines.at(-1) === '') lines.pop()
  return <div className="sa-diff">
    <pre>{lines.map((line, index) =>
      <span key={index} className={`sa-diff-line ${diffLineClass(line)}`}>{line === '' ? ' ' : line}</span>)}</pre>
  </div>
}

/**
 * The dialog's own on-demand request state: a read in flight, the host's worktree diff, or the failure that ended it.
 * @typedef {{
 *   loading?: boolean,
 *   error?: any,
 *   path?: string,
 *   request?: { path?: string, runId?: string, candidateId?: string },
 *   gone?: boolean,
 *   data?: {
 *     available?: boolean,
 *     reason?: string,
 *     path?: string,
 *     worktree?: string,
 *     baseSha?: string | null,
 *     baseMissing?: boolean,
 *     ticketId?: string,
 *     runId?: string,
 *     source?: string, candidate?: string, candidateCommit?: string,
 *     diff?: string,
 *     bytes?: number,
 *     omitted?: number,
 *     truncated?: boolean,
 *     files?: {
 *       path?: string, additions?: number, deletions?: number, digest?: string,
 *       binary?: boolean, truncated?: boolean,
 *     }[],
 *   } | null,
 * }} DiffRequestState
 */
/**
 * The placeholder a settled-but-empty read shows. The host answers `undefined` when the Ticket itself is gone: without
 * the `gone` branch the dialog would sit on "reading the diff" forever, because neither `loading` nor `error` is set
 * again. Pure so the render regression can assert all three branches without mounting the dialog.
 * @param {DiffRequestState} state
 * @returns {'ticket.diffLoading' | 'ticket.diffTicketGone' | null}
 */
export function diffPlaceholderKey(state) {
  const value = state ?? {}
  if (value.loading || value.error || value.data) return null
  return value.gone ? 'ticket.diffTicketGone' : 'ticket.diffLoading'
}

/**
 * Body of the "view diff" dialog: loading, unavailable, empty and truncated states all answer in place.
 * @param {{ state?: DiffRequestState, onRetry?: () => void }} props
 */
export function DiffCard({ state = {}, onRetry }) {
  const { t } = usePanel()
  if (state.loading) return <Skeleton rows={4} />
  if (state.error) return <ErrorState error={state.error} onRetry={onRetry} />
  const placeholder = diffPlaceholderKey(state)
  if (placeholder) return <Hint>{pt(t, placeholder)}</Hint>
  const data = state.data
  const expectedCandidate = state.request?.candidateId
  const expectedRun = state.request?.runId
  if ((expectedRun && data.runId !== expectedRun)
    || (expectedCandidate && (data.source !== 'candidate' || data.candidate !== expectedCandidate))) {
    return <Hint>{pt(t, 'ticket.diffPinnedUnavailable')}</Hint>
  }
  if (data.available !== true) {
    return <Hint>{data.reason === 'not-a-worktree' ? pt(t, 'ticket.diffNotGit')
      : data.reason === 'git-failed' ? pt(t, 'ticket.diffFailed')
      : expectedRun || expectedCandidate || data.source === 'candidate' ? pt(t, 'ticket.diffPinnedUnavailable')
      : pt(t, 'ticket.diffUnavailable')}</Hint>
  }
  const files = Array.isArray(data.files) ? data.files : []
  const additions = files.reduce((total, file) => total + (Number(file.additions) || 0), 0)
  const deletions = files.reduce((total, file) => total + (Number(file.deletions) || 0), 0)
  // Locale number formatting and a non-breaking space keep the size from wrapping away from its unit (audit P3).
  const limit = `${new Intl.NumberFormat(timeLocale(t.lang)).format(Math.max(1, Math.round((Number(data.bytes) || 0) / 1024)))}\u00A0KB`
  const omitted = Number(data.omitted) || 0
  const filePath = typeof data.path === 'string' && data.path ? data.path : (typeof state.path === 'string' ? state.path : '')
  const pathRow = filePath ? <div className="sa-mono" style={{ overflowWrap: 'anywhere' }}>{filePath}</div> : null
  const head = <div className="sa-actions" style={{ flexWrap: 'wrap' }}>
    <span className="sa-hint">{pt(t, 'ticket.diffSummary', { files: files.length, additions, deletions })}</span>
    {data.runId ? <span className="sa-hint">{pt(t, 'ticket.diffRun', { run: shortId(data.runId, 10) })}</span> : null}
    {data.source === 'candidate' ? <span className="sa-hint" title={data.candidateCommit}>
      {pt(t, 'ticket.diffCandidate', { candidate: data.candidate ?? '—', sha: shortId(data.candidateCommit, 10) })}
    </span> : data.source === 'saved-patch'
      ? <span className="sa-hint">{pt(t, 'ticket.diffSavedPatch')}</span>
      : <span className="sa-hint">{pt(t, 'ticket.diffWorktree')}</span>}
    {data.baseSha ? <span className="sa-hint">{pt(t, 'ticket.diffBase', { sha: String(data.baseSha).slice(0, 8) })}</span> : null}
    <CopyButton value={String(data.diff ?? '')} label={pt(t, 'ticket.diffCopy')} />
  </div>
  const notes = data.truncated
    ? [<Hint key="truncated">{pt(t, 'ticket.diffTruncated', { limit, omitted })}</Hint>]
    : omitted > 0 ? [<Hint key="omitted">{pt(t, 'ticket.diffOmitted', { count: omitted })}</Hint>] : []
  if (!String(data.diff ?? '').trim()) return <>{pathRow}{head}<Hint>{pt(t, 'ticket.diffEmpty')}</Hint></>
  return <>{pathRow}{head}{notes}<DiffBody text={data.diff} /></>
}

/** One sentence explaining what a failed run means and how to recover. */
export function failureHint(t, error, steps) {
  const text = String(error ?? '')
  if (/no changes/i.test(text)) return pt(t, 'detail.failedNoChanges')
  if (/Cannot read propert|reading 'get'|host context/i.test(text)) return pt(t, 'detail.failedInternal')
  if (/CLI not found|ENOENT|not logged in/i.test(text)) return pt(t, 'detail.failedCli')
  if (/timed out/i.test(text)) return pt(t, 'detail.failedTimeout')
  if (/gate/i.test(text) || steps.some(step => step.startsWith(pt(t, 'ticket.step.gate')))) return pt(t, 'detail.failedGate')
  return pt(t, 'detail.failedGeneric')
}

/** The three automation modes, mirroring lib/live/schedule.js AUTOMATION_MODES. */
export const AUTOMATION_MODES = ['off', 'heartbeat', 'schedule']

/** Form snapshot of one stored automation: numbers stay strings until save so a half-typed field is never coerced. */
export function automationFormOf(automation) {
  const value = automation && typeof automation === 'object' ? automation : {}
  const mode = AUTOMATION_MODES.includes(value.mode) ? value.mode : 'off'
  const interval = Number(value.intervalMinutes)
  return {
    enabled: value.enabled === true && mode !== 'off',
    mode,
    intervalMinutes: Number.isFinite(interval) && interval > 0 ? String(interval) : '60',
    at: /^\d{2}:\d{2}$/.test(String(value.at ?? '')) ? String(value.at) : '09:00',
    maxExecutions: value.maxExecutions === null || value.maxExecutions === undefined ? '' : String(value.maxExecutions),
  }
}

/**
 * P2-1 automation card: the operator sets how a Ticket runs itself. The block only exists for a Ticket that already
 * carries an automation config (an older host, or a Ticket that never opted in, renders nothing).
 */
export function AutomationCard({ ticket, onSaved }) {
  const { t, notify } = usePanel()
  const model = usePanelData()
  const act = model?.actions
  const automation = ticket?.automation && typeof ticket.automation === 'object' ? ticket.automation : undefined
  const signature = JSON.stringify(automation ?? null)
  const [form, setForm] = useState(() => automationFormOf(automation))
  const [saving, setSaving] = useState(false)
  const [failure, setFailure] = useState(undefined)
  // Audit P2: invalid numbers are explained at the field that produced them, and the focus moves to the first one.
  const [fieldErrors, setFieldErrors] = useState({})
  const intervalRef = useRef(null)
  const atRef = useRef(null)
  const maxExecutionsRef = useRef(null)
  // Re-sync only when the stored config actually changed AND the form is still untouched: a poll that returned a config
  // edited elsewhere used to wipe a half-typed form (review P3). `synced` is the snapshot the form was last filled from.
  const synced = useRef(automationFormOf(automation))
  useEffect(() => {
    const next = automationFormOf(automation)
    setForm(previous => {
      if (JSON.stringify(previous) !== JSON.stringify(synced.current)) return previous
      synced.current = next
      return next
    })
  }, [signature])
  // A Ticket without a stored config still needs an entry point to opt in; only the terminal "put away" states hide
  // the card (a dismissed/closed Ticket will never run again by schedule).
  const update = patch => { setForm(previous => ({ ...previous, ...patch })); setFieldErrors({}) }
  const setMode = mode => {
    setFieldErrors({})
    setForm(previous => ({ ...previous, mode,
      enabled: mode === 'off' ? false : (previous.mode === mode ? previous.enabled : true) }))
  }
  const validate = () => {
    const errors = {}
    if (form.mode === 'heartbeat') {
      const minutes = Number(form.intervalMinutes)
      if (!Number.isInteger(minutes) || minutes < 10 || minutes > 1440) errors.intervalMinutes = pt(t, 'auto.intervalInvalid')
    }
    if (form.mode === 'schedule' && !/^\d{2}:\d{2}$/.test(String(form.at ?? ''))) errors.at = pt(t, 'auto.atInvalid')
    const limit = String(form.maxExecutions ?? '').trim()
    if (limit !== '') {
      const max = Number(limit)
      if (!Number.isInteger(max) || max < 1 || max > 10000) errors.maxExecutions = pt(t, 'auto.maxExecutionsInvalid')
    }
    return errors
  }
  const save = async () => {
    if (saving || !act?.setAutomation) return
    // Audit P2: the host used to receive Number('')/NaN/out-of-range values, with only a generic failure afterwards.
    const errors = validate()
    if (Object.keys(errors).length) {
      setFieldErrors(errors)
      const first = errors.intervalMinutes ? intervalRef : errors.at ? atRef : maxExecutionsRef
      first.current?.focus()
      return
    }
    setFieldErrors({})
    setSaving(true)
    setFailure(undefined)
    try {
      const patch = { mode: form.mode, enabled: form.enabled }
      if (form.mode === 'heartbeat') patch.intervalMinutes = Number(form.intervalMinutes)
      if (form.mode === 'schedule') patch.at = form.at
      const limit = String(form.maxExecutions ?? '').trim()
      patch.maxExecutions = limit === '' ? null : Number(limit)
      await act.setAutomation(ticket.id, patch)
      notify(pt(t, 'auto.saved'))
      await onSaved?.()
    } catch (error) {
      setFailure(error)
    } finally {
      setSaving(false)
    }
  }
  const heartbeat = form.mode === 'heartbeat'
  const schedule = form.mode === 'schedule'
  // A Ticket without a stored config still gets the card (off state); every fact reads the empty object, never crashes.
  const stored = automation ?? {}
  // Saving is an edit action, not part of the page: the bar appears only while the form differs from the stored config
  // (T12, same rule as the settings page).
  const savedSnapshot = automationFormOf(automation)
  const dirty = form.mode !== savedSnapshot.mode || Boolean(form.enabled) !== Boolean(savedSnapshot.enabled)
    || (form.mode === 'heartbeat' && String(form.intervalMinutes) !== String(savedSnapshot.intervalMinutes))
    || (form.mode === 'schedule' && String(form.at) !== String(savedSnapshot.at))
    || String(form.maxExecutions) !== String(savedSnapshot.maxExecutions)
  const executions = Math.max(0, Number(stored.executions) || 0)
  const maxExecutions = Number.isFinite(Number(stored.maxExecutions)) ? Number(stored.maxExecutions) : undefined
  const facts = [
    [pt(t, 'auto.nextRun'), stored.nextAt ? <When at={stored.nextAt} /> : '—'],
    [pt(t, 'auto.executions'), maxExecutions !== undefined
      ? pt(t, 'auto.executionsLimit', { count: executions, max: maxExecutions })
      : pt(t, 'auto.executionsValue', { count: executions })],
  ]
  if (stored.lastRunAt) facts.push([pt(t, 'auto.lastRun'), <When at={stored.lastRunAt} />])
  if (stored.lastTrigger) {
    facts.push([pt(t, 'auto.lastTrigger'),
      pt(t, stored.lastTrigger === 'schedule' ? 'auto.triggerSchedule' : 'auto.triggerHeartbeat')])
  }
  if (stored.lastSkipReason) facts.push([pt(t, 'auto.lastSkip'), autoSkipReasonText(t, stored.lastSkipReason)])
  // Automation is a setting, not the page: it folds to a single line and expands only when the operator opens it (T11).
  const summary = automationSummaryText(t, stored) || pt(t, 'auto.modeOff')
  return <Section id="sa-automation" title={pt(t, 'auto.section')}>
    <Folded summary={summary}>
      <div className="sa-card">
        <div className="sa-card-head">
          <span className="sa-card-title">{automationSummaryText(t, stored) || pt(t, 'auto.modeOff')}</span>
          <div className="sa-actions">
            <span className="sa-hint">{pt(t, 'auto.enabled')}</span>
            {/* With mode 'off' the host persists enabled=false whatever the switch says, so the switch would spring
                back on save (automationFormOf ANDs mode !== 'off'). Disable it instead of accepting a lie. */}
            <Switch checked={form.enabled && form.mode !== 'off'} disabled={form.mode === 'off'}
              onChange={value => update({ enabled: value })} label={pt(t, 'auto.enabled')} />
          </div>
        </div>
        <div className="sa-field">
          <span className="sa-field-head">{pt(t, 'auto.mode')}</span>
          <SegmentedControl value={form.mode} onChange={setMode} label={pt(t, 'auto.mode')}
            options={[{ value: 'off', label: pt(t, 'auto.modeOff') },
              { value: 'heartbeat', label: pt(t, 'auto.modeHeartbeat') },
              { value: 'schedule', label: pt(t, 'auto.modeSchedule') }]} />
        </div>
        {heartbeat
          ? <div className="sa-field sa-field-narrow">
            <span className="sa-field-head">{pt(t, 'auto.interval')}</span>
            <Input type="number" min={10} max={1440} step={5} value={form.intervalMinutes} inputRef={intervalRef}
              aria-label={pt(t, 'auto.interval')} aria-invalid={fieldErrors.intervalMinutes ? true : undefined}
              onChange={event => update({ intervalMinutes: event.target.value })} />
            {fieldErrors.intervalMinutes ? <small className="sa-error" role="alert">{fieldErrors.intervalMinutes}</small> : null}
            <small>{pt(t, 'auto.intervalHint')}</small>
          </div>
          : null}
        {schedule
          ? <div className="sa-field sa-field-narrow">
            <span className="sa-field-head">{pt(t, 'auto.at')}</span>
            <Input type="time" value={form.at} inputRef={atRef} aria-label={pt(t, 'auto.at')}
              aria-invalid={fieldErrors.at ? true : undefined}
              onChange={event => update({ at: event.target.value })} />
            {fieldErrors.at ? <small className="sa-error" role="alert">{fieldErrors.at}</small> : null}
            <small>{pt(t, 'auto.atHint')}</small>
          </div>
          : null}
        <div className="sa-field sa-field-narrow">
          <span className="sa-field-head">{pt(t, 'auto.maxExecutions')}</span>
          <Input type="number" min={1} max={10000} value={form.maxExecutions} inputRef={maxExecutionsRef}
            placeholder={pt(t, 'auto.maxExecutionsPlaceholder')} aria-label={pt(t, 'auto.maxExecutions')}
            aria-invalid={fieldErrors.maxExecutions ? true : undefined}
            onChange={event => update({ maxExecutions: event.target.value })} />
          {fieldErrors.maxExecutions ? <small className="sa-error" role="alert">{fieldErrors.maxExecutions}</small> : null}
          <small>{pt(t, 'auto.maxExecutionsHint')}</small>
        </div>
        {dirty || saving || failure
          ? <>
            <div className="sa-actions">
              <Button variant="primary" size="sm" icon={saving ? undefined : 'check'}
                disabled={saving || !act?.setAutomation} aria-busy={saving || undefined}
                onClick={() => { void save() }}>
                {saving ? <><StatusIcon state="ongoing" size={14} />{pt(t, 'auto.saving')}</> : pt(t, 'auto.save')}
              </Button>
              <span className="sa-hint">{pt(t, 'auto.disabledNote')}</span>
            </div>
            {failure ? <p className="sa-error" role="alert">{errorText(failure)}</p> : null}
          </>
          : null}
        <div style={{ marginTop: 'var(--sa-sp-8)' }}><KeyValues rows={facts} /></div>
      </div>
    </Folded>
  </Section>
}

/**
 * Full ticket detail. `id` is the engine ticket id; `page` says which tab hosts it so a row click on another tab
 * keeps the same route page.
 */
// One list drives both the jump row and the scroll observer, so a section can never be navigable from one and
// invisible to the other (the automation block used to be missing from both).
/** Statuses that may be dismissed (with cleanup): terminal failures, a question nobody will answer, and the
    finished-but-undelivered states the desk can otherwise ask about forever (D2-04/D2-09). */
export const TICKET_DISMISSABLE = ['failed', 'ci-failed', 'deploy-failed', 'queued', 'ready', 'awaiting-answer']

/** @param {{ status?: any }} ticket */
export function ticketDismissable(ticket) {
  return TICKET_DISMISSABLE.includes(String(ticket?.status ?? ''))
}

// A Ticket with four runs and a dozen timeline events is still short enough to read in one scroll; past this the two
// bottom ledgers fold so the request, the change summary and the acceptance card stay reachable (ui review P2).
export const RUNS_FOLD_AFTER = 3
export const TIMELINE_FOLD_AFTER = 10

export const DETAIL_JUMPS = [
  // R2-09: the request is what the Ticket is about, so it owns its own section above the change summary.
  { id: 'sa-ticket-request', labelKey: 'ticket.request' },
  // 任务交接：接手前要核对的事实聚合，紧跟需求之后（它是「我该做什么」，不是又一份证据）。
  { id: 'sa-ticket-handoff', labelKey: 'ticket.handoffCard' },
  { id: 'sa-ticket-changes', labelKey: 'ticket.changes' },
  { id: 'sa-acceptance', labelKey: 'ticket.acceptCard' },
  { id: 'sa-automation', labelKey: 'auto.section' },
  { id: 'sa-ticket-gates', labelKey: 'ticket.gates' },
  { id: 'sa-ticket-runs', labelKey: 'ticket.runs' },
  { id: 'sa-ticket-timeline', labelKey: 'ticket.timeline' },
]

/** A jump must land on a section this Ticket really renders: dismissed/closed hides automation, no gate result hides gates. */
export function ticketVisibleJumps(ticket, hasGateResults) {
  const status = typeof ticket?.status === 'string' ? ticket.status : ''
  return DETAIL_JUMPS.filter(jump => {
    // The request section is also hidden when the body only repeats the title (the head shows it), so the jump for it
    // must disappear with the section: a jump that scrolls to nothing reads as a broken link.
    if (jump.id === 'sa-ticket-request') return !requestIsTitle(ticket)
    if (jump.id === 'sa-automation') return !['dismissed', 'closed'].includes(status)
    if (jump.id === 'sa-ticket-gates') return Boolean(hasGateResults)
    return true
  })
}

/** Whitespace-insensitive comparison for "the body is just the title": both come from the same message text. */
function normalized(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim()
}

/** A Ticket whose body only repeats its title renders the head alone; printing 「需求」 again would say it twice. */
export function requestIsTitle(ticket) {
  return !ticket?.body || normalized(ticket.body) === normalized(ticket.title)
}

/** 与 Host isWritableRoleBrief 等价的降级判定；服务端返回 writable 时优先使用服务端结果。 */
function isWritableBrief(brief) {
  if (!brief || typeof brief !== 'object') return false
  if (brief.readOnly === true || brief.readonly === true || brief.permissions?.readOnly === true) return false
  if (/^(?:readonly|read-only|read_only)$/i.test(String(brief.mode ?? ''))) return false
  const workType = String(brief.workType ?? '').toLowerCase()
  if (['investigation', 'review', 'analysis', 'research'].includes(workType)) return false
  const text = ['responsibilities', 'norms', 'delivery', 'dataScope', 'prompt', 'summary']
    .map(key => (typeof brief[key] === 'string' ? brief[key] : '')).join('；')
  if (/(?:只读|仅调查|仅审阅|只调查|只分析|只审阅|不得修改|不得改动|禁止修改|禁止改动|不要修改|不修改(?:代码|文件|工作树)|read[- ]?only|do not (?:modify|edit|change)|never (?:modify|edit|change))/i.test(text)) return false
  const writeType = ['development', 'dev', 'implementation', 'change'].includes(workType)
  const writeText = /(?:修改|改动|修复|实现|新增|添加|编写|编码|开发|重构|提交|推送|合并|部署|建表|改表|删除|写入代码|modify|implement|fix|edit|refactor|commit|push|merge|deploy)/i.test(text)
  return writeType || writeText
}

/** Render a role-guard verdict with conflict points, basis snapshot and human decision controls. */
export function RoleGuardPanel({ guard, target, onDone }) {
  const { t, notify } = usePanel()
  const model = usePanelData()
  const act = model?.actions
  const [reason, setReason] = useState('')
  const [targetInstanceId, setTargetInstanceId] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [instances, setInstances] = useState([])
  const [open, setOpen] = useState(null)
  const status = guard?.status ?? ''
  const snap = guard?.snapshot ?? {}
  const conflicts = Array.isArray(guard?.conflictPoints) ? guard.conflictPoints : []
  const decision = guard?.decision ?? null
  useEffect(() => {
    if (status === 'allowed' || !act?.instances) return undefined
    let alive = true
    Promise.resolve(act.instances()).then(result => {
      if (!alive) return
      const list = Array.isArray(result?.instances) ? result.instances : Array.isArray(result) ? result : []
      setInstances(list.filter(item => item && item.roleStatus === 'active'
        && !['exited', 'needs-reassignment'].includes(item.status)
        && (typeof item.writable === 'boolean' ? item.writable : isWritableBrief(item.effectiveBrief))))
    }).catch(() => { /* non-fatal: confirmation still available */ })
    return () => { alive = false }
  }, [status])
  if (!guard || !status) return null
  if (status === 'allowed') {
    const ignoredPoints = Array.isArray(guard.ignoredConflictPoints) ? guard.ignoredConflictPoints
      : Array.isArray(decision?.ignoredConflictPoints) ? decision.ignoredConflictPoints : []
    return decision ? <div className="sa-role-guard" role="status" data-testid="role-guard-panel">
      <strong>{pt(t, 'roleGuard.title')} · {pt(t, 'roleGuard.allowed')}</strong>
      <p className="sa-hint">{pt(t, 'roleGuard.decided')} · {pt(t, 'roleGuard.decisionReceipt', {
        id: decision.id, action: pt(t, `roleGuard.decision.${decision.action}`), actor: decision.actor ?? '—',
        time: fullTime(decision.at, t.lang === 'en' ? 'en' : 'zh'), reason: decision.reason ?? '',
      })}</p>
      {ignoredPoints.length ? <div className="sa-hint">{pt(t, 'roleGuard.ignoredConflictPoints')}：{ignoredPoints.map(item => `${item.field}: ${item.excerpt}`).join('；')}</div> : null}
    </div> : null
  }
  const reasonKey = status === 'rejected' ? 'roleGuard.rejectReason'
    : status === 'pending_human' ? 'roleGuard.conflictReason' : 'roleGuard.reviewReason'
  const summary = pt(t, reasonKey, {
    role: snap.roleName || snap.roleId || '—', version: snap.roleVersion ?? '',
    points: conflicts.map(item => `${item.field}: ${item.excerpt ?? ''}`).join('；'),
  })
  const structuredWrite = Boolean(guard?.basis?.task?.structuredWrite)
  const canConfirm = status === 'pending_human'
    && guard?.confirmable === true
    && guard?.reviewRequired !== true
    && guard?.legacyUnbound !== true
    && !structuredWrite
  const confirmReason = status === 'rejected' || structuredWrite
    ? pt(t, 'roleGuard.structuredWriteOnlyReassign')
    : pt(t, 'roleGuard.confirmUnavailable')
  const closeDialog = () => {
    if (busy) return
    setOpen(null)
    setError('')
  }
  const submit = async action => {
    const trimmed = reason.trim()
    if (!trimmed) { setError(pt(t, 'roleGuard.reasonRequired')); return }
    if (action === 'reassign' && !targetInstanceId) { setError(pt(t, 'roleGuard.targetRequired')); return }
    setBusy(true); setError('')
    try {
      await act.roleGuardDecision({
        ...target, action, reason: trimmed, requestId: `ui-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        expectedSnapshot: snap.snapshotDigest ?? '',
        ...(target?.expectedRevision !== undefined ? { expectedRevision: target.expectedRevision } : {}),
        ...(action === 'reassign' ? { targetInstanceId } : {}),
      })
      notify(pt(t, 'roleGuard.done'))
      setReason(''); setOpen(null); await onDone?.()
    } catch (failure) { setError(errorText(failure)) }
    finally { setBusy(false) }
  }
  return <div className={`sa-plan-card sa-role-guard sa-role-guard--${status}`} role="status"
    data-testid="role-guard-panel" aria-live="polite">
    <div className="sa-plan-task-head sa-role-guard-head">
      <strong>{pt(t, 'roleGuard.title')} · {pt(t, `roleGuard.status.${status}`)}</strong>
      {guard.reasonCode ? <span className="sa-mono sa-hint">{guard.reasonCode}</span> : null}
    </div>
    <p className="sa-plan-task-title sa-role-guard-summary">{summary}</p>
    {conflicts.length ? <div>
      <span className="sa-hint">{pt(t, 'roleGuard.conflictPoints')}</span>
      <ul className="sa-role-guard-points">{conflicts.map((item, index) => <li key={index}>
        <span className="sa-mono">{item.field}</span>{item.excerpt ? `：${item.excerpt}` : ''}{item.rule ? ` (${item.rule})` : ''}
      </li>)}</ul>
    </div> : null}
    <p className="sa-hint sa-mono sa-role-guard-snapshot">{pt(t, 'roleGuard.snapshot', {
      digest: String(snap.snapshotDigest ?? '').slice(0, 12), role: snap.roleId || '—', version: snap.roleVersion ?? '—' })}</p>
    <div className="sa-plan-task-head sa-role-guard-actions">
      <Button size="sm" variant="outline" disabled={!canConfirm} title={canConfirm ? undefined : confirmReason}
        aria-describedby={canConfirm ? undefined : 'sa-role-guard-confirm-reason'}
        onClick={() => { setError(''); setOpen('confirm') }}>{pt(t, 'roleGuard.confirm')}</Button>
      <Button size="sm" variant="outline" onClick={() => { setError(''); setOpen('reassign') }}>{pt(t, 'roleGuard.reassign')}</Button>
    </div>
    {!canConfirm ? <p id="sa-role-guard-confirm-reason" className="sa-hint sa-role-guard-disabled-reason">{confirmReason}</p> : null}
    {open ? <Modal open onClose={closeDialog}
      title={`${pt(t, 'roleGuard.title')} · ${open === 'confirm' ? pt(t, 'roleGuard.confirm') : pt(t, 'roleGuard.reassign')}`}
      closeLabel={t('close')}
      description={open === 'confirm' ? pt(t, 'roleGuard.confirmScope') : pt(t, 'roleGuard.reassignScope')}
      footer={<>
        <Button size="sm" disabled={busy || (open === 'reassign' && !instances.length)}
          title={open === 'reassign' && !instances.length ? pt(t, 'roleGuard.noTargets') : undefined}
          onClick={() => { void submit(open === 'confirm' ? 'confirm_readonly' : 'reassign') }}>
          {open === 'confirm' ? pt(t, 'roleGuard.confirm') : pt(t, 'roleGuard.reassign')}</Button>
        <Button size="sm" variant="ghost" disabled={busy} onClick={closeDialog}>{t('cancel')}</Button>
      </>}>
      <div className="sa-role-guard-form">
        <p className="sa-hint">{open === 'confirm' ? pt(t, 'roleGuard.confirmScope') : pt(t, 'roleGuard.reassignScope')}</p>
        {open === 'reassign' ? <label className="sa-field"><span className="sa-field-head">{pt(t, 'roleGuard.target')}</span>
          <Select label={pt(t, 'roleGuard.target')} value={targetInstanceId}
            options={instances.map(item => ({ value: item.id, label: `${item.name ?? item.id} · ${item.roleId}` }))}
            onChange={value => setTargetInstanceId(value)} />
          {!instances.length ? <span className="sa-hint">{pt(t, 'roleGuard.noTargets')}</span> : null}</label> : null}
        <label className="sa-field"><span className="sa-field-head">{pt(t, 'roleGuard.reason')}</span>
          <Input value={reason} onChange={event => setReason(event.target.value)} aria-required="true" /></label>
        {error ? <p className="sa-hint" role="alert">{error}</p> : null}
      </div>
    </Modal> : null}
  </div>
}

export function TicketDetail({ id, page = 'execution', focusRun }) {
  const { t, navigate, notify, back, route } = usePanel()
  const model = usePanelData()
  const { data, error, loading, reload } = useLiveResource('engine/ticket/:id', { id }, 10000)
  // The nav now has an at-rest state: the first section is where the page opens, so it is the current one before
  // any click. Scroll-spy would be better, but a truthful default beats an all-inactive link row.
  const [activeJump, setActiveJump] = useState('sa-ticket-changes')
  // The two ledgers at the bottom of a Ticket (run records, timeline) are what made a long Ticket 26–56 screens tall.
  // They collapse when they get long and open again on demand, including through the jump strip.
  const [foldedSections, setFoldedSections] = useState({})
  const sectionOpen = (sectionId, defaultOpen) => foldedSections[sectionId] ?? defaultOpen
  const setSectionOpen = (sectionId, next) => setFoldedSections(current => ({ ...current, [sectionId]: next }))
  const [focusRunTick, setFocusRunTick] = useState(0)
  const [focusedRunId, setFocusedRunId] = useState('')
  const [missingFocusRun, setMissingFocusRun] = useState('')
  const focusRequestRef = useRef('')
  const dataRuns = Array.isArray(data?.runs) ? data.runs : []
  const dataReady = Boolean(data?.ticket)
  const runsSignature = dataRuns.map(run => `${run?.id ?? ''}:${run?.status ?? ''}`).join('|')
  const FOLDABLE_SECTIONS = ['sa-ticket-runs', 'sa-ticket-timeline']
  const jumpsRef = useRef(null)
  const navRef = useRef(null)
  // The jump row is a horizontal scroller on a phone (8 destinations do not fit 353 px). Scrolling the page must keep
  // the current destination visible inside it, or the nav silently hides where you are (ui review P1-2).
  useEffect(() => {
    const box = jumpsRef.current
    const active = box?.querySelector("[data-active='true']")
    if (!box || !active || active.offsetLeft === undefined) return
    const left = active.offsetLeft
    const right = left + active.offsetWidth
    if (left < box.scrollLeft) box.scrollLeft = Math.max(0, left - 8)
    else if (right > box.scrollLeft + box.clientWidth) box.scrollLeft = right - box.clientWidth + 8
  }, [activeJump])
  const [headStuck, setHeadStuck] = useState(false)
  const [filesExpanded, setFilesExpanded] = useState(false)
  // A new Ticket starts with the compact file list again (the component instance survives an id change).
  useEffect(() => { setFilesExpanded(false) }, [id])
  // P1 §3.2: the worktree diff is read on demand (the executor does not store patches), so the dialog owns a small
  // request state instead of the page poll.
  const [diffOpen, setDiffOpen] = useState(false)
  const [diff, setDiff] = useState({})
  useEffect(() => { setDiff({}); setDiffOpen(false) }, [id, focusRun])
  // AC-FIX-LEDGER-06: a run link / deep link expands the run ledger, scrolls to the row, highlights it and retries while
  // the page is still loading. An absent run leaves a visible status message instead of a silent no-op.
  useEffect(() => {
    if (!focusRun) {
      focusRequestRef.current = ''
      setFocusedRunId('')
      setMissingFocusRun('')
      return undefined
    }
    const requestKey = `${focusRun}#${focusRunTick}`
    if (focusRequestRef.current !== requestKey) {
      focusRequestRef.current = requestKey
      setSectionOpen('sa-ticket-runs', true)
    }
    let cancelled = false
    let retryTimer = 0
    let clearTimer = 0
    let attempts = 0
    const locate = () => {
      if (cancelled) return
      const node = document.getElementById(`sa-run-${focusRun}`)
      if (node) {
        setMissingFocusRun('')
        setFocusedRunId(focusRun)
        if (!node.hasAttribute('tabindex')) node.setAttribute('tabindex', '-1')
        if (typeof node.focus === 'function') node.focus({ preventScroll: true })
        scrollPanelTo(node, { align: 'center', behavior: ticketReduceMotion() ? 'auto' : 'smooth' })
        clearTimer = window.setTimeout(() => {
          if (!cancelled) setFocusedRunId(current => current === focusRun ? '' : current)
        }, 5000)
        return
      }
      if (!dataReady && attempts < 20) {
        attempts += 1
        retryTimer = window.setTimeout(locate, 100)
        return
      }
      if (!dataReady) return
      setFocusedRunId('')
      setMissingFocusRun(focusRun)
    }
    locate()
    return () => {
      cancelled = true
      window.clearTimeout(retryTimer)
      window.clearTimeout(clearTimer)
    }
  }, [focusRun, focusRunTick, dataReady, runsSignature])
  // "Add a requirement and rerun": the box stays local until submitted; the host appends the revision and starts
  // the dry run, so the page only clears it and lets the existing poll show the new run.
  const [revisionText, setRevisionText] = useState('')
  const [revisionError, setRevisionError] = useState(false)
  const headRef = useRef(null)
  // The PageHead (title/status/primary action) scrolls away; the sticky tier-2 row re-shows that context once it is
  // out of view, so a deep scroll never leaves only the section links and the generic page chrome (C31).
  // The threshold lives in a ref, not in a closure: the effect re-runs on every poll, and a fresh `stuck = false` meant
  // the first frame after a poll compared against the wrong state and the bar stayed stuck after scrolling back up (M-2).
  const stuckRef = useRef(false)
  useEffect(() => { stuckRef.current = false; setHeadStuck(false) }, [id])
  useEffect(() => {
    const node = headRef.current ?? document.querySelector('.sa-page-head')
    const root = document.querySelector('.sa-scroll')
    if (!node || !root) return undefined
    // Audit P3: one read per animation frame, and a state write only when the threshold actually flips (a scroll
    // event used to force two layouts and two renders per frame).
    let frame = 0
    const measure = () => {
      frame = 0
      const head = node.getBoundingClientRect()
      const scroll = root.getBoundingClientRect()
      // An unlaid-out head reports every edge as 0, which reads as "scrolled away" and would move the primary action
      // into the sticky bar on first paint (and in any zero-layout test environment).
      if (!head.height) return
      // The compact context appears only once the real PageHead is under the sticky nav (a small overlap margin keeps
      // it from flickering at the boundary).
      const next = head.bottom <= scroll.top + 8
      if (next === stuckRef.current) return
      stuckRef.current = next
      setHeadStuck(next)
    }
    const schedule = () => { if (!frame) frame = requestAnimationFrame(measure) }
    measure()
    root.addEventListener('scroll', schedule, { passive: true })
    return () => {
      root.removeEventListener('scroll', schedule)
      if (frame) cancelAnimationFrame(frame)
    }
  }, [id, data])
  const act = model?.actions
  const refreshAll = useCallback(async () => { await Promise.all([model?.reload?.(), reload()]) }, [model, reload])
  // The diff dialog fetches once, on first open; a retry button re-issues the same read.
  // Clicking through files quickly used to leave the slowest (oldest) read on screen: only the newest request may write.
  const diffSeq = useRef(0)
  const loadDiff = useCallback(async (request = {}) => {
    if (!act?.ticketDiff) return
    const seq = (diffSeq.current = (diffSeq.current ?? 0) + 1)
    const { path } = request
    setDiff({ loading: true, path, request })
    try {
      const data = await act.ticketDiff(id, request)
      if (seq !== diffSeq.current) return
      setDiff(data === undefined ? { path, request, gone: true } : { path, request, data })
    }
    catch (error) { if (seq === diffSeq.current) setDiff({ error, path, request }) }
  }, [act, id])
  const openDiff = (path, run) => {
    setDiffOpen(true)
    void loadDiff({ path, ...(run?.id ? { runId: run.id } : {}),
      ...(run?.candidate?.id ? { candidateId: run.candidate.id } : {}) })
  }
  const revision = useAction(async () => {
    const text = String(revisionText ?? '').trim()
    // The submit button stays clickable when empty (audit P3): this inline reason is the explanation, not a silent no-op.
    if (!text) { setRevisionError(true); return }
    await act.addRevision(id, text)
    setRevisionText('')
    setRevisionError(false)
    notify(pt(t, 'ticket.revisionStarted'))
  }, { reload: refreshAll })
  const dryRun = useAction(() => act.runTicket(id, { dryRun: true, wait: false }), { reload: refreshAll })
  const retry = useAction(() => act.runTicket(id, { dryRun: false, wait: false }), { reload: refreshAll })
  const publish = useAction(async () => {
    await act.publishTicket(id)
    notify(pt(t, 'toast.publishStarted'))
  }, { reload: refreshAll })
  const refreshCi = useAction(() => act.refreshCi(id), { reload: refreshAll })
  // The one-click conflict repair: it rebases the branch and force-pushes it, so the existing MR follows and the normal
  // auto-merge takes over again. It is not a silent retry — a policy-blocked merge is refused by the host.
  const mergeRepair = useAction(async () => {
    await act.mergeRepair(id)
    notify(pt(t, 'ticket.mergeRepairStarted'))
  }, { reload: refreshAll })
  const verify = useAction(async () => {
    const result = await act.verifyTicket(id)
    notify(pt(t, result?.verification?.uat?.ok ? 'toast.verifyOk' : 'toast.verifyDown'))
  }, { reload: refreshAll })
  const acceptPass = useAction(async () => {
    const result = await act.acceptTicket(id, { ok: true })
    const cleanup = result?.cleanup ?? result?.ticket?.links?.cleanup
    notify(pt(t, cleanup ? (cleanup.failed ? 'detail.acceptCleanupFailedShort' : 'detail.acceptCleanupDone') : 'ticket.acceptRecorded'))
    return cleanup
  }, { reload: refreshAll })
  const acceptFail = useAction(async intents => {
    await act.acceptTicket(id, { ok: false, intents: Array.isArray(intents) ? intents : undefined })
    setRejectIntents([])
    notify(pt(t, 'ticket.rejectRecorded'))
  }, { reload: refreshAll })
  const dismiss = useAction(async () => {
    const result = await act.dismissTicket(id, pt(t, 'detail.dismissDefaultReason'))
    const cleanup = result?.cleanup ?? result?.ticket?.links?.cleanup
    // Audit P2: a failed cleanup still leaves the branch/worktree behind, so do not claim they were deleted.
    notify(pt(t, cleanup ? (cleanup.failed ? 'detail.dismissCleanupFailed' : 'detail.dismissRecorded') : 'detail.dismissRecordedBare',
      { reason: cleanup?.failed ?? '' }))
    return cleanup
  }, { reload: refreshAll })
  // P0 gate decisions (contract §3.2): release skips the gate and delivers, retry re-runs the gates, stop fails the
  // Ticket. Each one reloads both the detail and the shared status model, so the parked state never lingers on screen.
  const gateRelease = useAction(async () => { await act.gateAction(id, 'release'); notify(pt(t, 'detail.gateReleased')) },
    { reload: refreshAll })
  const gateRetry = useAction(async () => { await act.gateAction(id, 'retry'); notify(pt(t, 'detail.gateRetried')) },
    { reload: refreshAll })
  const gateStop = useAction(async () => { await act.gateAction(id, 'stop'); notify(pt(t, 'detail.gateStopped')) },
    { reload: refreshAll })
  // P1-5: resume an interrupted run from its checkpoint (the host falls back to re-running the whole Ticket).
  const resume = useAction(async () => {
    await act.resumeTicket(id, latestRunFor(data?.ticket ?? {}, sortRunsNewestFirst(data?.runs))?.id)
    notify(pt(t, 'detail.resumed'))
  }, { reload: refreshAll })
  // AC-FIX-RUNTIME-02: acknowledge an unverified interrupted run; this only unblocks a new run, never rewrites the old one.
  const acknowledge = useAction(async () => {
    const reason = String(ackReason ?? '').trim()
    if (!reason) { setAckError(true); return }
    const runId = latestRunFor(data?.ticket ?? {}, sortRunsNewestFirst(data?.runs))?.id
    await act.acknowledgeRun(id, { runId, reason })
    setAckOpen(false)
    setAckReason('')
    setAckError(false)
    notify(pt(t, 'detail.ackDone'))
  }, { reload: refreshAll })
  // T03/N04 AC-SDLC-015: rework continues from the frozen candidate the run verified, not from whatever the worktree
  // looks like now; the button only exists while a run really froze one.
  const restoreCandidate = useAction(async () => { await act.restoreCandidate(id); notify(pt(t, 'detail.candidateRestored')) },
    { reload: refreshAll })
  // §7.6: rerun under another bot is a new run with an explicit override; the Ticket keeps its own fields.
  const rerunBot = useAction(async bot => {
    await act.runTicket(id, { dryRun: false, wait: false, bot })
    notify(pt(t, 'detail.botRerunDone', { id: bot }))
  }, { reload: refreshAll })
  const stopRun = useAction(async () => { await act.stopTicket(id); notify(pt(t, 'ticket.stopDone')) }, { reload: refreshAll })
  // P1-4: the answer buffer stays local until submitted; answering re-runs the Ticket as a new run.
  const [answerText, setAnswerText] = useState('')
  // A click on an empty answer explains itself inline instead of leaving a silently disabled button (audit P3).
  const [answerError, setAnswerError] = useState(false)
  const [ackOpen, setAckOpen] = useState(false)
  const [ackReason, setAckReason] = useState('')
  const [ackError, setAckError] = useState(false)
  // P1-3: rejection intents are optional checkboxes next to the reject button.
  const [rejectIntents, setRejectIntents] = useState([])
  // A ticked reason belongs to the Ticket it was ticked on.
  useEffect(() => { setRejectIntents([]) }, [id])
  useEffect(() => { setAckOpen(false); setAckReason(''); setAckError(false) }, [id])
  const answer = useAction(async () => {
    const text = String(answerText ?? '').trim()
    if (!text) { setAnswerError(true); return }
    await act.answerTicket(id, text)
    setAnswerText('')
    setAnswerError(false)
    notify(pt(t, 'detail.answerSent'))
  }, { reload: refreshAll })
  // Which confirmation dialog the ⋯ menu opened (`publish` / `retry`); mirrors TicketRow's menu behavior (critique #4).
  const [pending, setPending] = useState(null)
  // Keyboard walk-through (critique G6): Escape leaves the detail, but never while a dialog or menu owns the key.
  useEffect(() => {
    const onKeyDown = event => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      // An open dialog/menu owns Escape; the trigger wrapper itself is always in the DOM, so test the role.
      if (document.querySelector('.sa-modal') || document.querySelector('[role="menu"]')) return
      // Audit P1: Escape inside a field cancels that field (blur) instead of navigating away and losing the draft;
      // only a key pressed outside editable content is the page-level "go back".
      const target = typeof Element !== 'undefined' && event.target instanceof Element ? event.target : null
      const editable = target ? target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])') : null
      if (editable) { editable.blur(); return }
      back()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [back])

  // Keep the section link row honest while the page scrolls; a click-only active state went stale after one scroll.
  useEffect(() => {
    if (typeof IntersectionObserver === 'undefined') return undefined
    const root = document.querySelector('.sa-scroll')
    if (!root) return undefined
    // Same filtered list as the jump row (audit P2): a hidden section is neither linked nor observed.
    const ticket = data?.ticket ?? {}
    const runs = sortRunsNewestFirst(data?.runs)
    const gates = latestGatesOf({ ...ticket, runs })
    const hasGates = gates.gates.length > 0 || Boolean(ticket.pendingGate ?? gates.run?.pendingGate)
    const nodes = ticketVisibleJumps(ticket, hasGates).map(jump => document.getElementById(jump.id)).filter(Boolean)
    if (!nodes.length) return undefined
    // The nav's at-rest state was hard-coded to 需求/改动, but a Ticket whose body repeats its title hides 需求. Start on
    // the first section that is actually on the page (review L-18).
    const visibleIds = nodes.map(node => node.id)
    setActiveJump(current => (visibleIds.includes(current) ? current : visibleIds[0]))
    const observer = new IntersectionObserver(entries => {
      const visible = entries.filter(entry => entry.isIntersecting)
        .sort((left, right) => left.boundingClientRect.top - right.boundingClientRect.top)
      if (visible[0]) setActiveJump(visible[0].target.id)
    }, { root, rootMargin: '-96px 0px -58% 0px', threshold: [0, 1] })
    for (const node of nodes) observer.observe(node)
    return () => observer.disconnect()
  }, [id, data])
  if (!id) return <EmptyState icon="inbox" title={pt(t, 'thread.noSelection')} hint={pt(t, 'thread.noSelectionHint')} />
  // P0 §3.6.6: a missing Ticket (404) is an empty state — "找不到该工单" — not a broken connection with a retry that
  // can never succeed. Any other failure keeps the URL and offers a retry.
  if (error?.missing && !data) return <EmptyState icon="inbox" title={pt(t, 'detail.ticketMissing')} hint={pt(t, 'detail.ticketMissingHint')}
    action={<Button variant="outline" size="sm" onClick={back}>{t('back')}</Button>} />
  if (error && !data) return <ErrorState error={error} onRetry={reload} />
  if (loading) return <Skeleton rows={5} />

  const ticket = data?.ticket
    ? { ...data.ticket, ...(data.goalTitle ? { goalTitle: data.goalTitle } : {}) }
    : {}
  // The host returns runs oldest-first; every helper below reads the list as newest-first (latest gate, latest summary).
  const runs = sortRunsNewestFirst(data?.runs)
  const trigger = data?.trigger
  const decision = data?.decision
  const thread = data?.thread
  const config = model?.data?.config ?? {}
  const view = ticketStatus(ticket)
  const acceptanceView = ticketAcceptanceOf(ticket)
  // The parked gate lives on the Ticket (decorate passes it through) with the run as the fallback source of truth.
  const pendingGate = ticket.pendingGate
    ?? runs.find(run => run && run.id === ticket.runId && run.pendingGate)?.pendingGate
    ?? runs.find(run => run && run.pendingGate)?.pendingGate
  const gateBlocked = ticket.status === 'gate-blocked'
  // Gate results are only worth a section when there is a result (or a parked gate) to show (T9).
  const gateView = latestGatesOf({ ...ticket, runs })
  const parkedGate = ticket.pendingGate ?? gateView.run?.pendingGate
  // P1-3 payloads are part of the ticket view; an older host simply has neither and the acceptance/gate blocks stay hidden.
  const acceptanceRecord = data?.acceptance && typeof data.acceptance === 'object' ? data.acceptance : null
  // A verification-only round has no run gates but still carries results and raw output, so it keeps the section.
  const acceptanceChecks = latestAcceptanceRound(acceptanceRecord)?.checks
  const hasGateResults = gateView.gates.length > 0 || Boolean(parkedGate)
    || (Array.isArray(acceptanceChecks) && acceptanceChecks.length > 0)
  // P1: the newest operation decides whether the run can be resumed; the parked question decides the answer banner.
  const latestRun = latestRunFor(ticket, runs)
  const reportTicket = handoffIsReport(ticket, latestRun, data?.routeSelection)
    || data?.routePreview?.deliverable === 'report'
  const frozenCandidate = latestRun?.candidate?.commit && !latestRun.candidate.error ? latestRun.candidate : undefined
  // AC-04: a stopped run keeps its checkpoint too, so the same resume action serves interrupted and stopped runs.
  const interrupted = latestRun?.status === 'interrupted' || latestRun?.status === 'stopped'
  const resumeUnverified = interrupted && latestRun?.interruption?.canResume === false
  const runChecks = ticket.links?.runChecks && typeof ticket.links.runChecks === 'object' ? ticket.links.runChecks : {}
  const rawAck = resumeUnverified && latestRun?.id ? runChecks[latestRun.id] : null
  const ackEntry = rawAck && typeof rawAck === 'object' && !Array.isArray(rawAck) ? rawAck : null
  const runUnverifiedBlocked = resumeUnverified && !ackEntry
  // A run in flight has nothing to launch: the dry-run action belongs to the ⋯ menu, not the primary slot (T3).
  const running = latestRun?.status === 'running' || ticket.status === 'working'
  const awaitingAnswer = ticket.status === 'awaiting-answer'
  const pendingQuestion = ticket.pendingQuestion ?? latestRun?.pendingQuestion
  const answerOptions = Array.isArray(pendingQuestion?.options) ? pendingQuestion.options.filter(option => typeof option === 'string') : []
  const previousAnswers = Array.isArray(ticket.answers) ? ticket.answers.filter(entry => entry && typeof entry === 'object') : []
  const activities = Array.isArray(data?.activities) ? data.activities.filter(entry => entry && typeof entry === 'object') : []
  const failedRun = view.state === 'error' ? runs.find(run => run.status === 'failed') : undefined
  const failedSteps = (failedRun?.steps ?? [])
    .filter(step => step.state === 'failed' && step.name !== 'error').map(step => ticketStepLabel(t, step.name))
  const canRun = !runUnverifiedBlocked && executorOn(config)
  // R2-10: match the server's PUBLISHABLE_STATUSES (ready/failed/pushed) — a queued Ticket has not run yet, so
  // offering "发布 MR" on it promised an action the API rejects.
  const canPush = canRun && config.executor?.allowPush === true && publishableStatusOf(ticket)
  // A merge-repair run rewrites the branch on purpose, so the publishable-status list does not apply to it: what it
  // needs is the executor, an allowed push and a branch to move.
  const canRepair = canRun && config.executor?.allowPush === true && Boolean(ticket.links?.branch)
  // D2-09: finished-but-not-delivered Tickets (a dry run, a real run with push disabled) and queued stubs are
  // abandoned through the same cleanup path as a failed one, so the switch to remove them is not hidden behind `failed`.
  const dismissable = ticketDismissable(ticket)
  // push mode records the GitHub `/pull/new/` URL without a PR number; the link alone still counts as an MR.
  const hasMr = Boolean(ticket.links?.mergeRequest?.iid || ticket.links?.mergeRequest?.webUrl)
  // Which repository this Ticket runs on (contract §12): the derived name/id plus the local clone and branch flow.
  const repos = panelRepos(model?.data)
  const repoId = ticket.repoId ?? panelDefaultRepo(model?.data)
  const repo = repos.find(entry => entry && entry.id === repoId)
  const repoName = ticket.repoName ?? repo?.name ?? repoId
  const repoVerifyMode = ticket.repoVerifyMode ?? repo?.verifyMode
  const rules = Array.isArray(decision?.rules) ? decision.rules : []
  const authRows = [
    [pt(t, 'ticket.scope'), ticket.scope ?? '—'],
    [pt(t, 'ticket.policy'), decision?.policyVersion ?? '—'],
    [pt(t, 'ticket.strength'), decision?.strength ? pt(t, `strength.${decision.strength}`) : '—'],
    [pt(t, 'ticket.origin'), trigger ? <span className="sa-mono">{liveShortId(trigger.id)}</span> : '—'],
    [pt(t, 'ticket.basis'), reasonLabel(t, decision?.reason ?? ticket.origin?.reason) || '—'],
  ]
  if (thread?.key) authRows.push([t('term.thread'), <Button variant="ghost" size="sm"
    onClick={() => navigate({ page: 'trigger', id: thread.key })}>{thread.title ?? liveShortId(thread.key)}</Button>])
  // P1 routing: before the next run show who routing suggests (and whether it will be applied).
  const routePreview = data?.routePreview && typeof data.routePreview === 'object' ? data.routePreview : null
  // §4.1/AC12: a repository's own bot file never takes effect, and the page says so whether or not a route preview
  // exists (a terminal Ticket has none, and that is when believing the repository's file took effect is most costly).
  const drift = data?.botDrift && typeof data.botDrift === 'object' ? data.botDrift : undefined
  if (drift?.ignored) {
    authRows.push([pt(t, 'detail.botDriftLabel'),
      <span>{pt(t, 'detail.botDrift', { path: String(drift.worktreeFile ?? ''),
        store: String(drift.storeFile ?? '') })}</span>])
  }
  if (routePreview) {
    // Deliverable, required capabilities and backend are separate facts: a read-only report is not "the same route"
    // as a code change, and an operator override must be visible as such.
    const capabilities = (routePreview.capabilities ?? []).map(capability => pt(t,
      `st.routeCap${capability.charAt(0).toUpperCase()}${capability.slice(1)}`)).join(' · ')
    authRows.push([pt(t, 'detail.routeLabel'),
      `${pt(t, { report: 'st.routeReport' }[routePreview.deliverable] ?? 'st.routeChange')}`
      + `${capabilities ? ` · ${capabilities}` : ''} · ${routePreview.backend}`])
  }

  // Acceptance is a human decision: it gets its own card, its own two sign-off buttons, and (unlike the action row)
  // never goes through the ⋯ menu. The mode comes from the repository (contract §12): `merged` repositories accept
  // after the merge, `deployed` ones after the UAT deployment.
  const acceptance = ticket.links?.acceptance
  const accepted = acceptance?.ok === true
  // Evidence decides the shape of the acceptance block: two cards only when there is something in them, otherwise one
  // sentence. A gate-blocked Ticket used to spend ~200px on "还没有合并请求 / 还没有 UAT 验收记录" (T10).
  const uatEvidence = ticket.links?.verification?.uat ?? ticket.links?.deployment?.uat
  // The auto-verify budget is per commit; when it is spent the panel must say so instead of looking stuck.
  const autoVerifyLimit = ticket.links?.autoVerify?.lastSkipReason === 'auto-verify-limit'
    && ['mr-open', 'ci-pending', 'deploy-pending'].includes(ticket.status)
  const hasAcceptanceEvidence = Boolean(ticket.links?.mergeRequest?.iid || ticket.links?.mergeRequest?.webUrl
    || ticket.links?.verification?.merged === true || uatEvidence)
  const acceptMode = ticket.repoAcceptance ?? 'deployed'
  const canAccept = acceptMode === 'merged'
    ? (ticket.status === 'merged' || ticket.links?.verification?.merged === true)
    : ticket.status === 'deployed'
  const manualVerify = repoVerifyMode === 'manual'
  // Revision: a person can append requirements and rerun; the form hides while a run or a question owns the Ticket.
  const revisions = Array.isArray(ticket.revisions) ? ticket.revisions : []
  const revisionBlocked = ticket.status === 'working' ? 'working'
    : ticket.status === 'awaiting-answer' ? 'answer'
      : ['dismissed', 'closed'].includes(ticket.status) || accepted ? 'ended' : undefined
  const uatUrl = manualVerify ? undefined : (repo?.uatUrl ?? config.gitlab?.uatUrl)
  const busy = { dryRun: dryRun.busy, retry: retry.busy, publish: publish.busy, refreshCi: refreshCi.busy,
    verify: verify.busy, mergeRepair: mergeRepair.busy }
  // One state-following primary action (retry a failed run, review a pending acceptance, publish a finished dry run,
  // open the merged MR once accepted, dry run otherwise) plus a ⋯ menu for every other action (critique #4, O15).
  const activeRun = ticket.status === 'working' || ticket.status === 'queued' || ticket.status === 'preparing'
    || Boolean(ticket.stopRequested)
  const failed = view.state === 'error'
  const needsAcceptance = !accepted && view.group === 'waiting' && canAccept
  // A finished dry run is not "run it again": the next decision is publish. The rerun stays in the ⋯ menu.
  const dryRunReady = ticket.status === 'ready' && !interrupted && !accepted && !failed
  const mrUrl = ticket.links?.mergeRequest?.webUrl
  // Auto-merge refused by GitLab. The reason decides the offer: a conflict is repaired from here (rebase + force push),
  // a policy block is the person's to settle in GitLab — showing the same button for both would lie about what it does.
  const mergeBlocked = ticket.status === 'merge-blocked'
  const mergeBlocker = ticket.links?.autoMerge ?? {}
  const mergeConflict = mergeBlocker.reason === 'conflict' || ticket.links?.mergeRequest?.hasConflicts === true
  const primaryAction = awaitingAnswer
    // A parked question owns the primary slot: the answer form is the banner right below the header.
    ? <Button variant="primary" size="sm" onClick={() =>
      scrollPanelTo('sa-answer', { behavior: ticketReduceMotion() ? 'auto' : 'smooth' })}>{pt(t, 'primary.answer')}</Button>
    : failed
    ? <>
      {canRun
        ? <ConfirmButton label={pt(t, 'ticket.retry')} title={pt(t, 'retryTitle')}
          message={pt(t, 'retryConfirm', { title: ticket.title ?? ticket.id })} variant="primary" icon="refresh"
          confirmLabel={pt(t, 'detail.confirmRetry')} onConfirm={async () => { await retry.run() }} />
        // A disabled control still has to say why; the reason is a focusable InfoTip next to it, not a title tooltip.
        : <>
          <Button variant="primary" size="sm" disabled>{pt(t, 'ticket.retry')}</Button>
          <InfoTip text={pt(t, 'ticket.retryUnavailable')} warn />
        </>}
      {/* T03/N04 AC-SDLC-015: a failed run keeps its frozen candidate, so rework can continue from what was verified
          instead of from whatever the worktree holds now. */}
      {frozenCandidate
        ? <Button variant="outline" size="sm" icon="refresh" disabled={restoreCandidate.busy || running}
          onClick={() => { void restoreCandidate.run() }}>{pt(t, 'detail.restoreCandidate')}</Button>
        : null}
    </>
    : accepted
      // An accepted Ticket has nothing left to run: the merged MR is a real link, otherwise only the ⋯ menu stays.
      ? (safeHttpUrl(mrUrl) ? <a className="sa-btn sa-btn-primary sa-btn-sm"
        href={safeHttpUrl(mrUrl)} target="_blank" rel="noopener noreferrer" style={{ textDecoration: 'none' }}>
        {pt(t, 'primary.openMr')}</a> : null)
      : needsAcceptance
        ? <Button variant="primary" size="sm" onClick={() =>
          scrollPanelTo('sa-acceptance', { behavior: ticketReduceMotion() ? 'auto' : 'smooth' })}>
          {pt(t, 'primary.accept')}
        </Button>
        // A parked gate already carries all three decisions in the banner above this row, and running work has
        // nothing to launch — both states keep only the ⋯ menu, so the page never shows a second button that either
        // duplicates the banner or invites "start another run" (T2/T3).
        : gateBlocked || running || mergeBlocked
          ? null
          // P1-5: an interrupted run is resumable, so it outranks the generic dry-run action.
          : interrupted
            ? <>
              {resumeUnverified
                ? ackEntry
                  ? <Button variant="primary" size="sm" disabled={retry.busy || !canRun}
                    onClick={() => { void retry.run() }}>{pt(t, retry.busy ? 'detail.resumeBusy' : 'detail.rerun')}</Button>
                  : <Button variant="primary" size="sm" icon="refresh" onClick={() => setAckOpen(true)}>
                    {pt(t, 'detail.ackOpen')}</Button>
                : <Button variant="primary" size="sm" disabled={resume.busy || !canRun || resumeUnverified}
                  onClick={() => { void resume.run() }}>{pt(t, resume.busy ? 'detail.resumeBusy' : 'detail.resume')}</Button>}
              {!canRun ? <InfoTip text={pt(t, 'ticket.retryUnavailable')} warn /> : null}
            </>
            : dryRunReady
              ? <>
                <Button variant="primary" size="sm" icon="external"
                  disabled={busy.publish || !canPush}
                  onClick={() => setPending('publish')}>{pt(t, 'menu.publish')}</Button>
                {!canPush ? <InfoTip text={pt(t, 'ticket.publishUnavailable')} warn /> : null}
              </>
              : <>
                <Button variant="primary" size="sm" disabled={busy.dryRun || !canRun}
                  onClick={() => { void dryRun.run() }}>{pt(t, 'ticket.dryRun')}</Button>
                {!canRun ? <InfoTip text={pt(t, 'ticket.dryRunUnavailable')} warn /> : null}
              </>
  const menuItems = [
    { key: 'verify', label: pt(t, 'menu.verify'), icon: 'review', onSelect: () => { void verify.run() }, disabled: busy.verify },
    { key: 'ci', label: pt(t, 'menu.refreshCi'), icon: 'refresh', onSelect: () => { void refreshCi.run() },
      disabled: busy.refreshCi || !hasMr },
    { key: 'dryRun', label: pt(t, 'ticket.dryRun'), icon: 'play', onSelect: () => { void dryRun.run() },
      disabled: busy.dryRun || !canRun, note: canRun ? undefined : pt(t, 'ticket.dryRunUnavailable') },
    // The publish entry only lives here when it is not already the primary action.
    ...(dryRunReady ? [] : [{ key: 'publish', label: pt(t, 'menu.publish'), icon: 'external',
      onSelect: () => setPending('publish'), disabled: busy.publish || !canPush,
      note: canPush ? undefined : pt(t, 'ticket.publishUnavailable') }]),
    // The repair entry only exists when there is a conflict to repair; the banner states why the other blocks are not.
    ...(mergeBlocked && mergeConflict
      ? [{ key: 'mergeRepair', label: pt(t, 'menu.mergeRepair'), icon: 'refresh',
        onSelect: () => setPending('mergeRepair'), disabled: busy.mergeRepair || !canRepair,
        note: canRepair ? undefined : pt(t, 'detail.mergeRepairUnavailable') }]
      : []),
    { key: 'retry', label: pt(t, 'ticket.retry'), icon: 'refresh', onSelect: () => setPending('retry'),
      disabled: busy.retry || !canRun, note: canRun ? undefined : pt(t, 'ticket.retryUnavailable') },
    { key: 'stop', label: pt(t, ticket.stopRequested ? 'ticket.stopping' : 'menu.stop'), icon: 'stop',
      onSelect: () => setPending('stop'), disabled: stopRun.busy || !activeRun || Boolean(ticket.stopRequested),
      note: !activeRun ? pt(t, 'ticket.stopUnavailable') : ticket.stopRequested ? pt(t, 'ticket.stopping') : undefined },
    // D2-04/D2-09: an awaiting-answer Ticket is parked until a person answers, and a ready/dry-run/gates-passed one is
    // waiting for a delivery decision that may never come — dismissing with cleanup is the way out of both.
    ...dismissable
      ? [{ key: 'dismiss', label: pt(t, 'detail.dismiss'), icon: 'stop', onSelect: () => setPending('dismiss') }] : [],
  ]
  const runPending = async action => { const done = await action.run(); if (done) setPending(null) }
  const confirmActionLabels = {
    retry: pt(t, 'detail.confirmRetry'),
    publish: pt(t, 'detail.confirmPublish'),
    stop: pt(t, 'detail.confirmStop'),
    // Only promise a deletion when there is a branch/worktree to delete.
    dismiss: ticket.links?.branch || ticket.links?.worktree
      ? pt(t, 'detail.confirmDismiss') : pt(t, 'detail.dismiss'),
    mergeRepair: pt(t, 'detail.confirmMergeRepair'),
  }
  const confirmDialog = pending
    ? <Modal open onClose={() => setPending(null)}
      title={pending === 'retry' ? pt(t, 'retryTitle') : pending === 'dismiss' ? pt(t, 'detail.dismissTitle')
        : pending === 'stop' ? pt(t, 'menu.stop') : pending === 'mergeRepair' ? pt(t, 'detail.mergeRepairTitle')
          : pt(t, 'ticket.publishTitle')}
      closeLabel={t('close')}
      description={pending === 'retry'
        ? pt(t, 'retryConfirm', { title: ticket.title ?? ticket.id })
        : pending === 'stop'
          ? pt(t, 'ticket.stopConfirm')
        : pending === 'mergeRepair'
          ? pt(t, 'detail.mergeRepairConfirm', { title: ticket.title ?? ticket.id, branch: ticket.links?.branch || '（无）' })
        : pending === 'dismiss'
          ? pt(t, 'detail.dismissConfirm', { title: ticket.title ?? ticket.id,
            branch: ticket.links?.branch || '（无）', worktree: ticket.links?.worktree || '（无）' })
          : pt(t, 'ticket.publishConfirm', { title: ticket.title ?? ticket.id })}
      footer={<>
        <Button variant="ghost" onClick={() => setPending(null)}>{t('cancel')}</Button>
        {/* The confirm button names the action it destroys; a destructive one (stop/dismiss) is styled as such. */}
        <Button variant={pending === 'dismiss' || pending === 'stop' ? 'danger' : 'primary'}
          disabled={pending === 'retry' ? busy.retry : pending === 'dismiss' ? busy.dismiss
          : pending === 'stop' ? stopRun.busy : pending === 'mergeRepair' ? busy.mergeRepair : busy.publish}
          onClick={() => { void runPending(pending === 'retry' ? retry : pending === 'dismiss' ? dismiss
            : pending === 'stop' ? stopRun : pending === 'mergeRepair' ? mergeRepair : publish) }}>
          {confirmActionLabels[pending] ?? t('confirm')}</Button>
      </>} />
    : null

  // P1 §3.2: the diff lives behind one dialog so the reading column stays about the worker's summary.
  const diffDialog = diffOpen
    ? <Modal open onClose={() => setDiffOpen(false)} title={pt(t, 'ticket.diffTitle')}
      closeLabel={t('close')} className="sa-diff-modal">
      <DiffCard state={diff} onRetry={() => { if (diff.request) void loadDiff(diff.request) }} />
    </Modal>
    : null

  const evidenceRun = focusRun ? runs.find(run => run.id === focusRun) : latestRun?.candidate?.commit ? latestRun : undefined
  const changes = changesOf(evidenceRun ? [evidenceRun] : focusRun ? [] : runs)
  const reviewFiles = evidenceRun?.candidate?.files
  if (Array.isArray(reviewFiles)) changes.files = reviewFiles.map(file => file.path).filter(Boolean)
  const events = ticketEvents(t, ticket, runs)
  // The banner names the cause in one short sentence; the original text of a recognised failure sits one fold below it,
  // so mapping the wording never hides the raw error (C9).
  const failureRaw = String(failedRun?.error ?? '').trim()
  const failureCause = failedRun ? codedFailure(t, failedRun.error, failedRun.errorI18n) : ''
  const failureBanner = failedRun && failureCause
    ? <div className="sa-banner sa-danger" role="alert"
      style={{ display: 'flex', alignItems: 'flex-start', gap: 'var(--sa-sp-8)' }}>
      <StatusIcon state="error" size={16} spin={false} />
      <div style={{ minWidth: 0, display: 'flex', flexDirection: 'column', gap: 'var(--sa-sp-4)' }}>
        <strong style={{ fontSize: 'var(--sa-fs-body)', lineHeight: 1.5 }}>{pt(t, 'detail.failedTitle')}</strong>
        {failureCause ? <p className="sa-error">{failureCause}</p> : null}
        {failureCause && failureRaw !== failureCause
          ? <Folded summary={pt(t, 'detail.rawError')}><p className="sa-error">{failureRaw}</p></Folded>
          : null}
        {failedSteps.length
          ? <p className="sa-hint">{pt(t, 'detail.failedSteps', { steps: failedSteps.join(' · ') })}</p>
          : null}
        <p className="sa-hint">{failureHint(t, failedRun.error, failedSteps)}</p>
      </div>
    </div>
    : null
  // P0 gate banner: what parked the run and the three human decisions; the failing output is folded and copyable.
  const gateBanner = gateBlocked
    ? <div id="sa-gate" className="sa-banner" role="alert"
      style={{ display: 'flex', alignItems: 'flex-start', gap: 'var(--sa-sp-8)' }}>
      <StatusIcon state="warning" size={16} spin={false} />
      <div style={{ minWidth: 0, display: 'flex', flexDirection: 'column', gap: 'var(--sa-sp-4)' }}>
        <strong style={{ fontSize: 'var(--sa-fs-body)', lineHeight: 1.5 }}>
          {pt(t, 'detail.gateTitle', { name: ticketGateLabel(t, pendingGate?.name) })}
        </strong>
        <p className="sa-hint">{pt(t, 'detail.gateIntro')}</p>
        <KeyValues rows={[
          [pt(t, 'detail.gateExit'), pendingGate?.exitCode === undefined ? '—' : String(pendingGate.exitCode)],
          [pt(t, 'detail.gateTimedOut'), pendingGate?.timedOut ? pt(t, 'detail.gateYes') : pt(t, 'detail.gateNo')],
          ...(Array.isArray(pendingGate?.changedPaths) && pendingGate.changedPaths.length
            ? [[pt(t, 'detail.gateChanged'), <span className="sa-mono">{pendingGate.changedPaths.join(' · ')}</span>]] : []),
        ]} />
        {pendingGate?.outputTail
          ? <Folded summary={pt(t, 'detail.gateOutput')}>
            <div className="sa-actions"><CopyButton value={String(pendingGate.outputTail)} /></div>
            <pre className="sa-pre">{String(pendingGate.outputTail)}</pre>
          </Folded>
          : <Hint>{pt(t, 'detail.gateNoOutput')}</Hint>}
        <div className="sa-actions">
          <ConfirmButton label={pt(t, 'detail.gateRelease')} title={pt(t, 'detail.gateReleaseTitle')}
            message={pt(t, 'detail.gateReleaseConfirm', { name: ticketGateLabel(t, pendingGate?.name),
              title: ticket.title ?? ticket.id })}
            confirmLabel={pt(t, 'detail.confirmGateRelease')}
            variant="primary" icon="play" onConfirm={async () => { await gateRelease.run() }} />
          <Button variant="outline" size="sm" icon="refresh" disabled={gateRetry.busy}
            onClick={() => { void gateRetry.run() }}>{pt(t, 'detail.gateRetry')}</Button>
          <ConfirmButton label={pt(t, 'detail.gateStop')} title={pt(t, 'detail.gateStopTitle')}
            message={pt(t, 'detail.gateStopConfirm', { title: ticket.title ?? ticket.id })}
            confirmLabel={pt(t, 'detail.confirmStop')}
            variant="danger" icon="stop" onConfirm={async () => { await gateStop.run() }} />
        </div>
      </div>
    </div>
    : null
  // P1-4 answer banner: the worker asked a question, so the one thing on screen is the question and the answer box.
  const answerQuestion = typeof pendingQuestion?.question === 'string' ? pendingQuestion.question : ''
  const answerBanner = awaitingAnswer
    ? <div id="sa-answer" className="sa-banner" role="alert"
      style={{ display: 'flex', alignItems: 'flex-start', gap: 'var(--sa-sp-8)' }}>
      <StatusIcon state="warning" size={16} spin={false} />
      <div style={{ minWidth: 0, flex: '1 1 auto', display: 'flex', flexDirection: 'column', gap: 'var(--sa-sp-8)' }}>
        <strong style={{ fontSize: 'var(--sa-fs-body)', lineHeight: 1.5 }}>{pt(t, 'detail.answerTitle')}</strong>
        <p className="sa-hint">{pt(t, 'detail.answerHint')}</p>
        {answerQuestion ? <p>{pt(t, 'detail.answerQuestion', { text: answerQuestion })}</p> : null}
        {answerOptions.length
          ? <div className="sa-actions">
            <span className="sa-hint">{pt(t, 'detail.answerOptions')}</span>
            {answerOptions.map((option, index) => <Button key={index} size="sm"
              variant={answerText === option ? 'primary' : 'outline'}
              aria-pressed={answerText === option}
              onClick={() => { setAnswerText(option); setAnswerError(false) }}>{option}</Button>)}
          </div>
          : null}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--sa-sp-4)' }}>
          <label htmlFor="sa-answer-input" className="sa-hint">{pt(t, 'detail.answerLabel')}</label>
          <div className="sa-actions" style={{ alignItems: 'flex-end' }}>
            <textarea id="sa-answer-input" name="answer" autoComplete="off"
              className="sa-textarea" rows={2} value={answerText}
              placeholder={pt(t, 'detail.answerPlaceholder')}
              aria-invalid={answerError ? true : undefined}
              onChange={event => { setAnswerText(event.target.value); setAnswerError(false) }} />
            <Button variant="primary" size="sm" icon="message"
              disabled={answer.busy}
              onClick={() => { void answer.run() }}>{pt(t, 'detail.answerSubmit')}</Button>
          </div>
        </div>
        {answerError ? <p className="sa-error" role="alert">{pt(t, 'detail.answerRequired')}</p> : null}
        <div className="sa-actions" style={{ alignItems: 'center' }}>
          <Button variant="ghost" size="sm" icon="stop" disabled={busy.dismiss}
            onClick={() => setPending('dismiss')}>{pt(t, 'detail.answerAbandon')}</Button>
          <span className="sa-hint">{pt(t, 'detail.answerAbandonHint')}</span>
        </div>
        {previousAnswers.length
          ? <Folded summary={pt(t, 'detail.answerHistory', { count: previousAnswers.length })}>
            <ul className="sa-list">{previousAnswers.map((entry, index) => <li key={index} className="sa-row">
              <div className="sa-row-main">
                <div className="sa-row-title">
                  <span style={{ whiteSpace: 'pre-wrap' }}>{String(entry.answer ?? '')}</span>
                </div>
                {entry.at ? <div className="sa-row-meta"><TicketStamp at={entry.at} /></div> : null}
              </div>
            </li>)}</ul>
          </Folded>
          : null}
      </div>
    </div>
    : null
  // P1-5 interrupted banner: the reason the resume action exists, so the phase label is never read as a healthy queue.
  const interruptedStop = interrupted ? runStopLabel(t, latestRun) : null
  const interruptedBanner = interrupted
    ? <div className="sa-banner" style={{ display: 'flex', alignItems: 'flex-start', gap: 'var(--sa-sp-8)' }}>
      <StatusIcon state="warning" size={16} spin={false} />
      <div style={{ minWidth: 0, flex: '1 1 auto', display: 'flex', flexDirection: 'column', gap: 'var(--sa-sp-4)' }}>
        <strong style={{ fontSize: 'var(--sa-fs-body)', lineHeight: 1.5 }}>
          {interruptedStop ? interruptedStop.label : pt(t, 'ticketState.interrupted')}
        </strong>
        <p className="sa-hint">{pt(t, resumeUnverified ? 'detail.resumeUnverified'
          : latestRun?.status === 'stopped' ? 'detail.stoppedHint' : 'detail.interruptedHint')}</p>
        {resumeUnverified && ackEntry
          ? <p className="sa-hint">{pt(t, 'detail.ackRecorded', { by: String(ackEntry.by ?? '—'), at: String(ackEntry.at ?? '—') })}</p>
          : null}
        {runUnverifiedBlocked && ackOpen
          ? <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--sa-sp-4)' }}>
            <label htmlFor="sa-ack-reason" className="sa-hint">{pt(t, 'detail.ackLabel')}</label>
            <textarea id="sa-ack-reason" name="ack-reason" autoComplete="off" className="sa-textarea" rows={2}
              maxLength={500} value={ackReason} placeholder={pt(t, 'detail.ackPlaceholder')}
              aria-invalid={ackError ? true : undefined} aria-describedby="sa-ack-hint"
              onChange={event => { setAckReason(event.target.value); setAckError(false) }} />
            <p id="sa-ack-hint" className="sa-hint">{pt(t, 'detail.ackHint')}</p>
            {ackError ? <p className="sa-error" role="alert">{pt(t, 'detail.ackReasonRequired')}</p> : null}
            <div className="sa-actions" style={{ alignItems: 'center' }}>
              <Button variant="primary" size="sm" disabled={acknowledge.busy}
                onClick={() => { void acknowledge.run() }}>{pt(t, acknowledge.busy ? 'detail.ackBusy' : 'detail.ackSubmit')}</Button>
              <Button variant="ghost" size="sm" disabled={acknowledge.busy}
                onClick={() => { setAckOpen(false); setAckError(false) }}>{pt(t, 'detail.ackCancel')}</Button>
            </div>
          </div>
          : null}
      </div>
    </div>
    : null
  // Merge-blocked banner: why the automatic merge stopped, and the one action this page can take about it. A conflict
  // is repaired in place (rebase + lease push on the same branch); a policy block sends the reader to the MR instead of
  // offering a button that would only be refused.
  const mergeBanner = mergeBlocked
    ? <div id="sa-merge" className="sa-banner sa-warning" role="alert"
      style={{ display: 'flex', alignItems: 'flex-start', gap: 'var(--sa-sp-8)' }}>
      <StatusIcon state="warning" size={16} spin={false} />
      <div style={{ minWidth: 0, display: 'flex', flexDirection: 'column', gap: 'var(--sa-sp-4)' }}>
        <strong style={{ fontSize: 'var(--sa-fs-body)', lineHeight: 1.5 }}>{pt(t, 'detail.mergeBlockedTitle')}</strong>
        <p className="sa-hint">
          {pt(t, mergeConflict ? 'detail.mergeBlockedConflict'
            : mergeBlocker.reason === 'policy' ? 'detail.mergeBlockedPolicy' : 'detail.mergeBlockedTransient')}
        </p>
        {mergeBlocker.detail ? <p className="sa-hint">{pt(t, 'detail.mergeBlockedDetail', { detail: String(mergeBlocker.detail) })}</p> : null}
        {mergeBlocker.error
          ? <Folded summary={pt(t, 'detail.rawError')}><p className="sa-error">{String(mergeBlocker.error)}</p></Folded>
          : null}
        <div className="sa-actions">
          {mergeConflict
            ? canRepair
              ? <ConfirmButton label={pt(t, 'detail.mergeRepair')} title={pt(t, 'detail.mergeRepairTitle')}
                message={pt(t, 'detail.mergeRepairConfirm', { title: ticket.title ?? ticket.id,
                  branch: ticket.links?.branch || '（无）' })}
                confirmLabel={pt(t, 'detail.confirmMergeRepair')} variant="primary" icon="refresh"
                onConfirm={async () => { await mergeRepair.run() }} />
              // A disabled control still says why it is disabled, like the retry/publish rows do.
              : <>
                <Button variant="primary" size="sm" icon="refresh" disabled>{pt(t, 'detail.mergeRepair')}</Button>
                <InfoTip text={pt(t, 'detail.mergeRepairUnavailable')} warn />
              </>
            : null}
          {safeHttpUrl(mrUrl)
            ? <a className="sa-btn sa-btn-outline sa-btn-sm" href={safeHttpUrl(mrUrl)} target="_blank"
              rel="noopener noreferrer" style={{ textDecoration: 'none' }}>{pt(t, 'primary.openMr')}</a>
            : null}
          <Button variant="ghost" size="sm" icon="refresh" disabled={busy.refreshCi || !hasMr}
            onClick={() => { void refreshCi.run() }}>{pt(t, 'menu.refreshCi')}</Button>
        </div>
      </div>
    </div>
    : null
  // A jump is only offered for a section this Ticket actually renders (dismissed/closed hide automation, a Ticket
  // without gate results hides the gates section) — the observer below uses the same filtered list.
  const jumps = ticketVisibleJumps(ticket, hasGateResults)
  // U-01: scroll the panel's own scroller. `scrollIntoView` also moved the host frame around the panel, so a section
  // jump pushed the DSH header and sidebar out of the viewport.
  const jumpTo = id => {
    setActiveJump(id)
    // Opening the target first: scrolling to a collapsed section would land on a heading with nothing under it.
    if (FOLDABLE_SECTIONS.includes(id)) setSectionOpen(id, true)
    // Inside the cockpit drawer the sticky section nav sits at the top of the scroll pane; its real height (it can
    // wrap) is the offset a jumped section must clear, on top of the usual 12px gap (AC-FIX-LAYOUT-04).
    const scroll = () => {
      const inDrawer = page === 'cockpit' || Boolean(navRef.current?.closest?.('.sa-ck-drawer-body'))
      const navHeight = inDrawer ? Math.max(0, Number(navRef.current?.offsetHeight) || 0) : 0
      scrollPanelTo(id, { behavior: ticketReduceMotion() ? 'auto' : 'smooth', gap: navHeight + 12 })
    }
    if (FOLDABLE_SECTIONS.includes(id)) window.requestAnimationFrame(() => window.requestAnimationFrame(scroll))
    else scroll()
  }
  // AC-FIX-LEDGER-06: opening a run expands the ledger and replaces the route so the ticket page is not pushed onto the
  // history stack a second time (back from a cockpit -> ticket -> run link still returns to the cockpit).
  const openRun = runId => {
    if (!runId) return
    setSectionOpen('sa-ticket-runs', true)
    setFocusRunTick(tick => tick + 1)
    navigate({ ...route, page, id, run: String(runId), ...(ticket.goalId ? { goal: ticket.goalId } : {}) }, true)
  }

  // P0 §3.6.6: the person's sign-off is a fact of the Ticket, so it never hides behind a scroll. It now rides on the
  // title row (right of the title, left of the actions) instead of owning a full-width line under the head; the jump
  // still lands on the acceptance card (`#sa-acceptance`). When the primary action already is that jump, the note
  // stays text only: two identical 去验收 controls side by side made the header read as a duplicated action.
  const acceptanceNote = acceptanceView.state === 'none'
    ? null
    : <span className="sa-page-head-note">
      <span>{acceptanceView.state === 'pending' ? pt(t, 'detail.acceptLinePending')
        : acceptanceView.state === 'accepted'
          ? pt(t, 'detail.acceptLineAccepted', { time: ticketStamp(acceptanceView.at, t.lang) || '—' })
          : pt(t, 'detail.acceptLineRejected', { time: ticketStamp(acceptanceView.at, t.lang) || '—' })}</span>
      {needsAcceptance ? null
        : <button type="button" className="sa-textlink" onClick={() => jumpTo('sa-acceptance')}>
          {pt(t, acceptanceView.state === 'pending' ? 'detail.acceptLineJump' : 'detail.acceptLineView')}
        </button>}
    </span>

  // The ⋯ menu is the only way to reach verify/CI/publish/retry/stop, so it travels with whatever tier is on screen: the
  // head while the head is visible, the sticky bar once the head has scrolled away (it used to leave the menu behind,
  // out of view, with only the primary action still reachable).
  const overflowAction = <Menu label={pt(t, 'menu.label')} items={menuItems} align="end"
    text={primaryAction ? undefined : pt(t, 'menu.label')} />

  // The header's right corner is the Ticket's control cluster: sign-off note, the one state-following primary action,
  // then the ⋯ menu. The menu opens leftwards (align end) because it now sits at the right edge of the content.
  const headActions = <>
    {acceptanceNote}
    {/* One primary action, one place: while the sticky bar is showing it, the head copy is not rendered, so the DOM
        never carries two same-named controls and a screen reader hears it once (review P3). */}
    {headStuck ? null : primaryAction}
    {/* AC-03: the stop entry also lives in the header while a run is active, so it is not buried in the ⋯ menu only. */}
    {activeRun && !ticket.stopRequested
      ? <Button size="sm" variant="ghost" icon="stop" disabled={stopRun.busy} onClick={() => setPending('stop')}>
        {pt(t, 'menu.stop')}
      </Button>
      : null}
    {/* While the sticky bar carries the controls, this copy steps aside so the page never holds two of each. */}
    {headStuck ? null : overflowAction}
  </>

  return <>
    <PageHead headRef={headRef} title={ticket.title ?? pt(t, 'ticket.loading')} actions={headActions}
      meta={<>
        <TicketStatusTag ticket={ticket} />
        <span className="sa-mono">{liveShortId(ticket.id, 10)}</span>
        {ticket.id ? <CopyButton value={ticket.id} label={pt(t, 'detail.copyTicketId')} /> : null}
        {ticket.updatedAt ? <When at={ticket.updatedAt} /> : null}
        {repoName ? <span className="sa-hint">{`${pt(t, 'repo.label')}：${repoName}`}</span> : null}
        {/* A goal's ticket should say which goal it serves; this is the reverse of the cockpit's ticket card link. */}
        {ticket.goalId ? <button type="button" className="chip outline mono sa-ticket-goal"
          title={pt(t, 'ticket.goalTitle')} onClick={() => navigate({ page: 'cockpit', goal: ticket.goalId })}>{ticket.goalId}</button> : null}
      </>} />
    {error ? <ErrorState error={error} onRetry={reload} /> : null}
    {answerBanner}
    {interruptedBanner}
    {failureBanner}
    {gateBanner}
    {mergeBanner}
    {confirmDialog}
    {diffDialog}
    <nav ref={navRef} className="sa-detail-nav" aria-label={pt(t, 'ticket.sectionNav')}>
      {headStuck ? <div className="sa-detail-context">
        <span className="sa-detail-context-title" title={ticket.title ?? ticket.id}>
          {ticket.title ?? pt(t, 'ticket.loading')}
        </span>
        <TicketStatusTag ticket={ticket} />
      </div> : null}
      <div className="sa-detail-jumps" ref={jumpsRef}>{jumps.map(jump => <button key={jump.id} type="button" className="sa-detail-jump"
        data-active={activeJump === jump.id ? 'true' : undefined}
        aria-current={activeJump === jump.id ? 'location' : undefined}
        onClick={() => jumpTo(jump.id)}>{pt(t, jump.labelKey)}</button>)}</div>
      {headStuck ? <div className="sa-detail-context-action">{primaryAction}{overflowAction}</div> : null}
    </nav>

    {/* R2-09: the request is read first, expanded by default; it used to be folded inside "what changed", which hid
        the one thing a Ticket is about behind a disclosure on the far side of the grid. A Ticket whose body is just
        its title printed the same paragraph twice (the head already shows it), so that case renders the head alone. */}
    {requestIsTitle(ticket)
      ? null
      : <Section id="sa-ticket-request" title={pt(t, 'ticket.request')}>
        <div className="sa-ticket-request"><MarkdownLite text={ticket.body} /></div>
      </Section>}

    {/* 0. 任务交接：接手的人先看这一块——目标、契约、运行链、冻结候选、未决与下一步，每一条都带能追溯的来源。 */}
    {ticket.dispatchGuard ? <Section id="sa-ticket-role-guard" title={pt(t, 'roleGuard.title')}>
      <RoleGuardPanel guard={ticket.dispatchGuard}
        target={{ targetType: 'ticket', ticketId: ticket.id, expectedRevision: ticket.roleGuardRevision ?? 0 }}
        onDone={refreshAll} />
    </Section> : null}

    <Section id="sa-ticket-handoff" title={pt(t, 'ticket.handoffCard')}>
      <TicketHandoffCard ticket={ticket} runs={runs} decision={decision} routeSelection={data?.routeSelection} onJump={jumpTo}
        onReviewCandidate={run => openDiff(undefined, run)}
        onOpenRun={openRun} />
    </Section>

    {data?.compliance && typeof data.compliance === 'object' ? (() => {
      const compliance = data.compliance
      const baseline = compliance.baseline ?? {}
      const scenarios = compliance.scenarios ?? {}
      const review = compliance.review ?? {}
      const gaps = Array.isArray(compliance.gaps) ? compliance.gaps : []
      const blocking = Array.isArray(review.blocking) ? review.blocking : []
      const evidenceRefs = Array.isArray(review.evidenceRefs) ? review.evidenceRefs : []
      const verdict = key => pt(t, `ck.compliance.verdict.${String(key ?? 'missing')}`)
      const rows = [
        [pt(t, 'ck.compliance.baseline'), baseline.specId
          ? pt(t, 'ck.compliance.baselineLine', { specId: baseline.specId, version: baseline.version ?? '—',
            status: baseline.status ?? '—', risk: baseline.risk ?? '—', profile: baseline.methodProfile ?? '—' })
          : pt(t, 'ck.compliance.none')],
        [pt(t, 'ck.compliance.scenarios'), pt(t, 'ck.compliance.scenariosCount', {
          covered: Number(scenarios.covered ?? 0), total: Number(scenarios.total ?? 0),
          h: Number(scenarios.kinds?.H ?? 0), e: Number(scenarios.kinds?.E ?? 0), inv: Number(scenarios.kinds?.INV ?? 0) })],
        [pt(t, 'ck.compliance.red'), pt(t, 'ck.compliance.redCount', { count: Array.isArray(compliance.red) ? compliance.red.length : 0 })],
        [pt(t, 'ck.compliance.review'), pt(t, 'ck.compliance.reviewVerdict', { verdict: verdict(review.verdict) })],
        ...['architecture', 'contract', 'ux', 'dataEffects'].map(name => [
          pt(t, `ck.compliance.dimension.${name}`), verdict(review.dimensions?.[name]?.verdict ?? 'missing')]),
        ...(blocking.length ? [[pt(t, 'ck.compliance.blocking'), blocking.join('; ')]] : []),
        ...(evidenceRefs.length ? [[pt(t, 'ck.compliance.evidenceRefs'), evidenceRefs.join(', ')]] : []),
      ]
      return <Section id="sa-ticket-compliance" title={pt(t, 'detail.compliance')}>
        <KeyValues rows={rows} />
        {gaps.length ? <div className="warn-box" style={{ marginTop: 'var(--sa-sp-8)' }}>
          {gaps.map((gap, index) => <div key={index} className="warn-item">
            <span>{typeof gap === 'string' ? gap : gap?.message ?? ''}</span></div>)}</div> : null}
      </Section>
    })() : null}

    {/* 1. What changed: repository, changed files and the worker's summary — gates stay in their section. */}
    <Section id="sa-ticket-changes" title={pt(t, 'ticket.changes')}>
      {/* On a wide panel the section splits the way it is read: the worker's summary (a 72ch reading column) on the
          left, and the evidence it talks about on the right — the changed files and the original request. On a narrow
          panel the grid collapses and the left column leads; the request stays folded so a long SQL paste cannot push
          the actual changes below the first screen (critique C24). */}
      {!changes.worker && !changes.files.length
        // Nothing to show at all: one sentence, not two empty columns.
        ? <Hint>{pt(t, reportTicket ? 'ticket.noChangesReport' : 'ticket.noChanges')}</Hint>
        : <div className="sa-changes-grid">
          <div className="sa-changes-main">
            <p className="sa-hint">
              {changes.workerRunId ? pt(t, 'ticket.workerSummaryRun', { run: liveShortId(changes.workerRunId, 10) })
                : pt(t, 'ticket.workerSummary')}
            </p>
            {changes.worker
              ? <WorkerReportBody text={String(changes.worker)} />
              : <Hint>{pt(t, reportTicket ? 'ticket.noChangesReport' : 'ticket.noChanges')}</Hint>}
          </div>
          <div className="sa-changes-side">
            <div className="sa-actions">
              <span className="sa-hint">{pt(t, 'ticket.changedFiles')}</span>
              <span className="sa-count" data-empty={changes.files.length === 0 ? 'true' : undefined}>{String(changes.files.length)}</span>
            </div>
            {changes.files.length
              ? <>
                {/* Each file name is the entry point to its own patch (only available while the worktree exists). */}
                <ul id="sa-changed-files" className="sa-list">
                  {changes.files.slice(0, CHANGES_FILES_RECENT).map((file, index) => <li key={index} className="sa-row">
                    <button type="button" className="sa-file-diff"
                      title={pt(t, 'ticket.diffOpenFile', { path: file })}
                      onClick={() => openDiff(file, evidenceRun ?? (focusRun ? { id: focusRun } : undefined))}>
                      <Icon name="diff" size={13} /><span className="sa-mono">{file}</span>
                    </button>
                  </li>)}
                </ul>
                {/* The overflow lives in its own region, present but hidden while collapsed: aria-expanded then
                    describes what is actually rendered (audit B round two). */}
                {changes.files.length > CHANGES_FILES_RECENT
                  ? <ul id="sa-changed-files-more" className="sa-list" hidden={!filesExpanded}>
                    {changes.files.slice(CHANGES_FILES_RECENT).map((file, index) => <li key={index} className="sa-row">
                      <button type="button" className="sa-file-diff"
                        title={pt(t, 'ticket.diffOpenFile', { path: file })}
                        onClick={() => openDiff(file, evidenceRun ?? (focusRun ? { id: focusRun } : undefined))}>
                        <Icon name="diff" size={13} /><span className="sa-mono">{file}</span>
                      </button>
                    </li>)}
                  </ul>
                  : null}
                {changes.files.length > CHANGES_FILES_RECENT
                  ? <div className="sa-actions">
                    <Button variant="ghost" size="sm" icon={filesExpanded ? 'chevron-up' : 'chevron-down'}
                      aria-expanded={filesExpanded} aria-controls="sa-changed-files-more"
                      onClick={() => setFilesExpanded(value => !value)}>
                      {pt(t, filesExpanded ? 'ticket.filesCollapse' : 'ticket.filesShowAll', { count: changes.files.length })}
                    </Button>
                  </div>
                  : null}
              </>
              : <Hint>{pt(t, reportTicket ? 'ticket.noChangesReport' : 'ticket.noChangedFiles')}</Hint>}
            <div className="sa-revision" style={{ marginTop: 'var(--sa-sp-8)' }}>
              <div className="sa-actions">
                <label htmlFor="sa-revision-input" className="sa-hint">{pt(t, 'ticket.revisionTitle')}</label>
              </div>
              {revisionBlocked
                ? <Hint>{pt(t, revisionBlocked === 'answer' ? 'ticket.revisionAwaitingAnswer'
                  : revisionBlocked === 'working' ? 'ticket.revisionWorking' : 'ticket.revisionEnded')}</Hint>
                : <>
                  <textarea id="sa-revision-input" name="revision" autoComplete="off"
                    className="sa-textarea sa-revision-input" rows={4} value={revisionText}
                    placeholder={pt(t, 'ticket.revisionPlaceholder')}
                    aria-invalid={revisionError ? true : undefined}
                    disabled={revision.busy}
                    onChange={event => { setRevisionText(event.target.value); setRevisionError(false) }} />
                  {revisionError ? <p className="sa-error" role="alert">{pt(t, 'ticket.revisionRequired')}</p> : null}
                  <div className="sa-actions">
                    {/* Clickable while empty, so the click gets the inline reason instead of a dead disabled button (audit P3). */}
                    <Button variant="primary" size="sm" icon="play"
                      disabled={revision.busy}
                      onClick={() => { void revision.run() }}>{pt(t, 'ticket.revisionSubmit')}</Button>
                  </div>
                  <Hint>{pt(t, 'ticket.revisionHint')}</Hint>
                </>}
              {revisions.length
                ? <div style={{ marginTop: 'var(--sa-sp-8)' }}>
                  <Folded summary={pt(t, 'ticket.revisionHistory', { count: revisions.length })}>
                    <ul className="sa-list">{revisions.map((entry, index) => <li
                      key={entry.id ?? entry.at ?? index} className="sa-row">
                      <div className="sa-row-main">
                        {entry.at ? <div className="sa-row-meta"><TicketStamp at={entry.at} /></div> : null}
                        <p style={{ margin: 0, whiteSpace: 'pre-wrap' }}>{String(entry.text ?? '')}</p>
                      </div>
                    </li>)}</ul>
                  </Folded>
                </div>
                : null}
            </div>
          </div>
        </div>}
    </Section>

    {/* 2. Acceptance: MR/UAT evidence plus the human sign-off actions. The acceptance state is already the PageHead
        tag, so this card only repeats the sign-off time once (critique #5: one "已验收" per screen). */}
    <Section id="sa-acceptance" title={pt(t, 'ticket.acceptCard')}>
      {autoVerifyLimit ? <Hint>{pt(t, 'ticket.autoVerifyLimit')}</Hint> : null}
      {hasAcceptanceEvidence
        ? <>
          <div className="sa-card-grid" style={{ marginBottom: 'var(--sa-sp-8)' }}>
            <MergeRequestCard ticket={ticket} /> <UatCard ticket={ticket} />
          </div>
          <div className="sa-actions" style={{ marginBottom: 'var(--sa-sp-8)' }}>
            {uatUrl ? <ExternalLink href={uatUrl}>{pt(t, 'ticket.openUat')}</ExternalLink>
              : manualVerify ? <Hint>{pt(t, 'ticket.manualVerifyHint')}</Hint>
              : <Hint>{pt(t, 'ticket.uatOpenHint')}</Hint>}
          </div>
        </>
        : <Hint>{pt(t, 'ticket.acceptEmpty')}</Hint>}
      {accepted
        ? <>
          {ticket.links?.cleanup
            ? <Hint>{ticket.links.cleanup.failed
              ? pt(t, 'detail.acceptCleanupFailed', { reason: ticket.links.cleanup.failed })
              : pt(t, 'detail.acceptCleanupDone')}</Hint>
            : null}
        </>
        : acceptance?.ok === false
          ? <Hint>{pt(t, 'ticket.acceptRejectedHint')}</Hint>
          : null}
      {canAccept && !accepted
        ? <>
          <Hint>{pt(t, acceptMode === 'merged' ? 'ticket.acceptHintMerged' : 'ticket.acceptHint')}</Hint>
          <div className="sa-actions">
            <ConfirmButton label={pt(t, 'ticket.acceptPass')} title={pt(t, 'ticket.acceptPassTitle')}
              message={pt(t, 'ticket.acceptPassConfirm', { title: ticket.title ?? ticket.id })}
              confirmLabel={pt(t, 'detail.confirmAcceptPass')}
              variant="primary" icon="decision" onConfirm={async () => { await acceptPass.run() }} />
            <ConfirmButton label={pt(t, 'ticket.acceptFail')} title={pt(t, 'ticket.acceptFailTitle')}
              message={pt(t, 'ticket.acceptFailConfirm', { title: ticket.title ?? ticket.id })}
              confirmLabel={pt(t, 'detail.confirmAcceptFail')}
              variant="danger" icon="blocked" onConfirm={async () => { await acceptFail.run(rejectIntents) }} />
          </div>
          {/* P1-3: rejection intents are optional and only travel with 验收不通过 (the pass POST has no such field). They
              used to sit above both buttons, reading as if they applied to passing too (review L-17). */}
          <div className="sa-actions" style={{ flexWrap: 'wrap', alignItems: 'center' }}>
            <span className="sa-hint">{pt(t, 'detail.acceptIntentsHint')}</span>
            {ACCEPTANCE_INTENTS.map(intent => <label key={intent}
              style={{ display: 'inline-flex', alignItems: 'center', gap: 'var(--sa-sp-4)', fontSize: 'var(--sa-fs-meta)' }}>
              <input type="checkbox" checked={rejectIntents.includes(intent)}
                onChange={event => setRejectIntents(previous => event.target.checked
                  ? [...previous, intent] : previous.filter(item => item !== intent))} />
              <span>{pt(t, ACCEPTANCE_INTENT_KEYS[intent])}</span>
            </label>)}
          </div>
        </>
        : !canAccept && !accepted && hasAcceptanceEvidence
          // Without evidence the empty-state sentence above already says what unlocks acceptance.
          ? <Hint>{pt(t, acceptMode === 'merged' ? 'ticket.acceptOnlyMerged' : 'ticket.acceptOnlyDeployed')}</Hint>
          : null}
    </Section>

    {/* P2-1: the Ticket's own automation config (a Ticket without config renders the card in the off state so the
        operator can opt in; dismissed/closed Tickets do not offer scheduling). */}
    {['dismissed', 'closed'].includes(ticket.status) ? null : <AutomationCard ticket={ticket} onSaved={refreshAll} />}

    {/* 3. gate results, 4. run records, 5. timeline (older events folded by default). */}
    {hasGateResults
      ? <Section id="sa-ticket-gates" title={pt(t, 'ticket.gates')}>
        <TicketGateResults ticket={{ ...ticket, runs }} record={acceptanceRecord} />
      </Section>
      : null}
    <Section id="sa-ticket-runs" title={pt(t, 'ticket.runs')} count={runs.length}
      collapsible={runs.length > RUNS_FOLD_AFTER} open={sectionOpen('sa-ticket-runs', runs.length <= RUNS_FOLD_AFTER)}
      onToggle={next => setSectionOpen('sa-ticket-runs', next)}>
      {missingFocusRun
        ? <p className="sa-hint" role="status">{pt(t, 'ticket.runFocusMissing', { run: missingFocusRun })}</p>
        : null}
      {runs.length
        ? <TicketRunRows runs={runs} choices={Array.isArray(data?.botChoices) ? data.botChoices : []}
          focusedRunId={focusedRunId} onRerun={rerunBot.run} onReviewCandidate={run => openDiff(undefined, run)}
          onOpenRun={openRun} />
        : <Hint>{pt(t, 'ticket.noRuns')}</Hint>}
    </Section>
    {/* P1-7: the host's own activity stream rides inside the timeline as a fold instead of being a second, identical-
        looking timeline above it (T16). */}
    <Section id="sa-ticket-timeline" title={pt(t, 'ticket.timeline')} count={events.length}
      collapsible={events.length > TIMELINE_FOLD_AFTER}
      open={sectionOpen('sa-ticket-timeline', events.length <= TIMELINE_FOLD_AFTER)}
      onToggle={next => setSectionOpen('sa-ticket-timeline', next)}>
      {activities.length
        ? <Folded summary={pt(t, 'ticket.activityFold', { count: activities.length })}>
          <TicketActivities activities={activities} />
        </Folded>
        : null}
      <TicketTimeline ticket={ticket} runs={runs} />
    </Section>

    {/* Secondary evidence stays at the bottom: the authorization basis and the rule table. */}
    <Folded summary={pt(t, 'ticket.auth')}>
      <KeyValues rows={authRows} />
      {rules.length ? <Folded summary={pt(t, 'thread.rulesDetail')}><ThreadRuleRows rules={rules} /></Folded> : null}
    </Folded>
  </>
}
