/* 驾驶舱 (§13.4/§13.7): one goal at a time. The rail is the queue of goals, the main column is the selected goal's
   projection, and the two drawers (execution queue, Ticket detail) are the Execution tab's old screens folded here.

   The projection is read-only by contract: `GET engine/goals` returns `{goals:[{id, projection}], queue}`, and every
   change is an action id from §13.5 sent to `POST engine/goals`. Nothing on this page computes progress, `needsHuman`
   or `nextAction` itself. */

import { useBoardMotion } from "./board-motion.js"
import { recallPageState, rememberPageState } from "./router.js"
import { goalTickets, goalMembers, memberHistory, memberTickets, matchesAcReceipt,
  dedupeConditionRows, dedupeEvidence, evidenceTypeGroups, packageAcRows } from "./cockpit-model.js"
import { Icon, hhmm, parseStructuredReport, safeHttpUrl, scrollPanelTo, structuredSummaryText } from "./util.js"
import { Button, CopyButton, DisclosureRow, IconButton, Input, Menu, Modal, SegmentedControl, SegmentedTabs, Select, StatusIcon, Tag } from "./controls.js"
import { useAction, usePanel, usePanelData } from "./api.js"
import { EmptyState, ErrorState, ExternalLink, Hint, Section, When } from "./widgets.js"
import { PAGE_TEXT, pt } from "./localtext.js"
import { codedText } from "./i18n.js"
import { useLiveResource } from "./live-model.js"
import { panelDefaultRepo, panelRepos, ticketBaseView, ticketStatus } from "./live-ui.js"
import { RoleGuardPanel, StructuredReportView, TicketDetail } from "./ticket-detail.js"
import { ExecutionQueuePage } from "./execution.js"
import { React, createPortal, h, useCallback, useEffect, useRef, useState } from "./react.js"

/** Escape closes a modal drawer and hands focus back to whatever opened it. The mask alone only serves the pointer.
 *  `fallbackSelector` names the control to focus when the opener is gone or was never focused (a deep-linked drawer). */
function useDialogKeys(open, onClose, panelRef, fallbackSelector, shouldRestore) {
  const closeRef = useRef(onClose)
  closeRef.current = onClose
  useEffect(() => {
    if (!open) return undefined
    const previous = typeof document === 'undefined' ? null : /** @type {HTMLElement | null} */ (document.activeElement)
    if (panelRef?.current && typeof panelRef.current.focus === 'function') panelRef.current.focus()
    const onKey = event => {
      const panel = panelRef?.current
      if (!panel?.contains(document.activeElement) || document.activeElement?.closest?.('.sa-modal')) return
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeRef.current?.() }
      if (event.key === 'Tab') {
        const items = [...panel.querySelectorAll('button:not(:disabled), a[href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex="0"]')]
          .filter(item => item.getClientRects().length)
        const first = items[0], last = items.at(-1)
        if (!items.length || document.activeElement === panel || document.activeElement === (event.shiftKey ? first : last)) {
          event.preventDefault(); (event.shiftKey ? last : first)?.focus()
        }
      }
    }
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('keydown', onKey)
      if (shouldRestore && !shouldRestore()) return
      const restore = previous && previous !== document.body && previous.isConnected
        ? previous
        : fallbackSelector ? document.querySelector(fallbackSelector) : null
      if (restore && typeof restore.focus === 'function') restore.focus()
    }
  }, [open, panelRef, fallbackSelector, shouldRestore])
}

Object.assign(PAGE_TEXT, {
  'ck.recovery.title': ['目标历史待恢复', 'Goal history needs recovery'],
  'ck.recovery.corrupt': ['目标索引损坏后已重建，当前列表可能不完整。请恢复经核对的目标索引，再重新加载插件；损坏原件已备份供核对。', 'The goal index was rebuilt after corruption, so this list may be incomplete. Restore a verified goal index and reload the plugin. The damaged original was backed up for inspection.'],
  'ck.recovery.missing': ['目标索引丢失，但仍有工作流台账目录，当前列表可能不完整。请核对备份并恢复目标索引，再重新加载插件。', 'The goal index was missing while workflow ledger directories remain, so this list may be incomplete. Check your backups, restore the goal index, and reload the plugin.'],
  'ck.recovery.emptyTitle': ['当前索引没有目标', 'No goals in the current index'],
  'ck.recovery.emptyHint': ['历史目标可能仍在备份中。新建目标不会恢复原有历史。', 'Historical goals may remain in backups. Creating a new goal will not restore that history.'],
  // Rail
  'ck.railTitle': ['目标', 'Goals'],
  'ck.newGoal': ['新建目标', 'New goal'],
  'ck.railNote': ['主入口在群里：发送「目标：…」。', 'Goals start in the group: send "目标：…".'],
  'ck.filter.all': ['全部', 'All'],
  'ck.filter.active': ['进行中', 'Active'],
  'ck.filter.stopped': ['已停止', 'Stopped'],
  'ck.filter.needs': ['需要你', 'Needs you'],
  'ck.filter.needsTitle': ['等待你确认、审批或处理的目标数。',
    'Goals waiting for your confirmation, approval, or action.'],
  'ck.needsBadge': ['需要你', 'Needs you'],
  // UI-01/UI-02「需要你」工作台：把 Host 投影给出的待办逐项列在目标表上方，点开直达对应目标/工单。
  'ck.needs.title': ['需要你处理', 'Needs your attention'],
  'ck.needs.count': ['{count} 项', '{count} items'],
  'ck.needs.hint': ['点击任意一项即可前往处理。',
    'Select any item to handle it.'],
  'ck.needs.openGoal': ['打开目标', 'Open goal'],
  'ck.needs.groupCount': ['{count} 项待你处理', '{count} waiting'],
  'ck.needs.unlinked': ['未关联目标的工单', 'Tickets without a goal'],
  'ck.needs.scope.goal': ['整目标受阻', 'Blocks the goal'],
  'ck.needs.scope.node': ['节点等待', 'Node waiting'],
  'ck.needs.scope.ticket': ['工单等待', 'Ticket waiting'],
  'ck.needs.sortBasis': ['排序：置顶 → 阻塞影响 → 等待时长 → 稳定 id', 'Sort: pinned → blocking impact → waiting time → stable id'],
  'ck.needs.impact.0': ['阻断目标推进/交付', 'Blocks goal progress/delivery'],
  'ck.needs.impact.1': ['阻断工作流节点', 'Blocks workflow node'],
  'ck.needs.impact.2': ['阻断工单', 'Blocks Ticket'],
  'ck.needs.impact.3': ['非阻断诊断', 'Non-blocking diagnostic'],
  'ck.needs.pin': ['置顶', 'Pin'],
  'ck.needs.unpin': ['取消置顶', 'Unpin'],
  'ck.needs.pinAria': ['置顶 {title}', 'Pin {title}'],
  'ck.needs.unpinAria': ['取消置顶 {title}', 'Unpin {title}'],
  'ck.needs.pinnedTag': ['已置顶', 'Pinned'],
  'ck.needs.pinError': ['置顶保存失败：{error}', 'Failed to save pin: {error}'],
  'ck.needs.waiting': ['已等待', 'Waiting'],
  'ck.reminders.title': ['合并提醒', 'Merged reminders'],
  'ck.reminders.readonlyNote': ['已读或关闭不授权决定；请逐项通过原路径处理。',
    'Reading or closing does not authorize any decision; handle each one through its original path.'],
  'ck.reminders.openPath': ['打开原路径', 'Open original path'],
  'ck.reminders.read': ['标为已读', 'Mark read'],
  'ck.reminders.readDone': ['已读', 'Read'],
  'ck.reminders.close': ['关闭提醒', 'Close reminder'],
  'ck.reminders.status.pending': ['待处理', 'Pending'],
  'ck.reminders.status.resolved': ['已处理', 'Handled'],
  'ck.reminders.status.expired': ['已过期', 'Expired'],
  'ck.reminders.decisionAria': ['决定：{title}', 'Decision: {title}'],
  'ck.reminders.actionError': ['提醒操作失败：{error}', 'Reminder action failed: {error}'],
  'ck.needs.error': ['待办列表读取失败，以下可能不完整。', 'The inbox failed to load; items below may be incomplete.'],
  'ck.needs.retry': ['重试', 'Retry'],
  'ck.needs.kind.acConfirm': ['人工 AC 待确认', 'Manual AC awaiting a verdict'],
  'ck.needs.kind.workflowNode': ['工作流节点等待人工', 'Workflow node waiting for a person'],
  'ck.needs.kind.ledger': ['验证台账待核对', 'Verification ledger needs review'],
  'ck.needs.kind.specMissing': ['规格缺失', 'Spec missing'],
  'ck.needs.kind.specParseError': ['规格解析失败', 'Spec parse error'],
  'ck.needs.kind.specIncomplete': ['规格不完整', 'Spec incomplete'],
  'ck.needs.kind.specDrift': ['规格已变化', 'Spec drifted'],
  'ck.needs.kind.repoMissing': ['仓库缺失', 'Repository missing'],
  'ck.needs.kind.roundLimit': ['达到轮次上限', 'Round cap reached'],
  'ck.needs.kind.ticketLimit': ['达到工单上限', 'Ticket cap reached'],
  'ck.needs.kind.stopped': ['目标已停止', 'Goal stopped'],
  'ck.needs.kind.acUnknown': ['AC 范围待核对', 'AC scope needs review'],
  'ck.needs.kind.generic': ['需要你处理', 'Needs you'],
  'ck.needs.kind.compliance': ['方法合规缺口', 'Method compliance gap'],
  'ck.needs.compliance.title': ['方法合规有未覆盖或缺失项', 'Method compliance has uncovered or missing items'],
  'ck.compliance.title': ['方法合规', 'Method compliance'],
  'ck.compliance.baseline': ['SPEC 基线', 'SPEC baseline'],
  'ck.compliance.none': ['暂无 SPEC 基线', 'No SPEC baseline'],
  'ck.compliance.scenarios': ['场景', 'Scenarios'],
  'ck.compliance.scenariosCount': ['覆盖 {covered}/{total}（主流程 {h} · 异常 {e} · 硬约束 {inv}）', 'Covered {covered}/{total} (Happy {h} · Edge {e} · Invariant {inv})'],
  'ck.compliance.risk': ['风险', 'Risk'],
  'ck.compliance.mode': ['模式', 'Mode'],
  'ck.compliance.red': ['失败复现记录', 'Failure repros'],
  'ck.compliance.redCount': ['{count} 条', '{count} entries'],
  'ck.compliance.review': ['四维评审', 'Four-dimension review'],
  'ck.compliance.reviewVerdict': ['结论：{verdict}', 'Verdict: {verdict}'],
  'ck.compliance.dimension.architecture': ['架构', 'Architecture'],
  'ck.compliance.dimension.contract': ['契约', 'Contract'],
  'ck.compliance.dimension.ux': ['体验', 'UX'],
  'ck.compliance.dimension.dataEffects': ['数据影响', 'Data effects'],
  'ck.compliance.gaps': ['未覆盖项 / 缺口', 'Uncovered / gaps'],
  'ck.compliance.noGaps': ['没有未覆盖项', 'No gaps'],
  'ck.compliance.shadow': ['当前仅提醒不阻断，建议补齐以下缺口。', 'Advisory mode only (non-blocking); close these gaps when ready.'],
  'ck.compliance.details': ['查看场景、检查项与原始记录', 'View scenarios, checks & raw records'],
  'ck.compliance.baselineLine': ['{specId} · v{version} · {status} · 风险 {risk} · {profile}', '{specId} · v{version} · {status} · risk {risk} · {profile}'],
  'ck.compliance.scenario.evidence': ['证据：{evidence}', 'Evidence: {evidence}'],
  'ck.compliance.scenario.covered': ['已覆盖', 'Covered'],
  'ck.compliance.scenario.uncovered': ['未覆盖', 'Uncovered'],
  'ck.compliance.scenario.red': ['Red', 'Red'],
  'ck.compliance.scenario.none': ['暂无场景', 'No scenarios'],
  'ck.compliance.redEntry': ['{scenarios} · {command}（退出 {exitCode}）', '{scenarios} · {command} (exit {exitCode})'],
  'ck.compliance.blocking': ['阻塞项', 'Blocking'],
  'ck.compliance.evidenceRefs': ['证据引用', 'Evidence refs'],
  'ck.compliance.verdict.pass': ['通过', 'Pass'],
  'ck.compliance.verdict.fail': ['不通过', 'Fail'],
  'ck.compliance.verdict.invalid': ['无效', 'Invalid'],
  'ck.compliance.verdict.missing': ['未评审', 'Not reviewed'],
  'ck.compliance.verdict.pending': ['待评审', 'Pending review'],
  'ck.needs.kind.gate': ['闸门未通过', 'Gate failed'],
  'ck.needs.kind.accept': ['等待验收', 'Awaiting acceptance'],
  'ck.needs.kind.publish': ['等待确认发布', 'Awaiting publish'],
  'ck.needs.kind.merge': ['合并被阻塞', 'Merge blocked'],
  'ck.needs.kind.staleDecision': ['换版旧输入失效', 'Stale after version change'],
  'ck.stale.inbox.title': ['旧版本 {old} 的输入已归档，不能授权 {new}', 'Archived {old} input cannot authorize {new}'],
  'ck.stale.inbox.detail': ['旧{kind}输入 · 原因：{reason} · 已归档，未生效', 'Old {kind} input · reason: {reason} · archived, not applied'],
  'ck.needs.kind.ticket': ['工单等待', 'Ticket waiting'],
  'ck.needs.action.reviewAc': ['审阅 AC', 'Review AC'],
  'ck.needs.action.openNode': ['查看节点', 'Open node'],
  'ck.needs.action.openLedger': ['查看台账', 'Open ledger'],
  'ck.needs.action.openGoal': ['查看目标', 'Open goal'],
  'ck.needs.action.openTicket': ['查看工单', 'Open Ticket'],
  'ck.needs.specMissing.title': ['仓库里没有可解析的 AC 表', 'No parseable AC table in the repository'],
  'ck.needs.specParseError.title': ['用例规格解析失败', 'The AC spec failed to parse'],
  'ck.needs.specIncomplete.title': ['用例规格还不完整', 'The AC spec is still incomplete'],
  'ck.needs.specDrift.title': ['范围内的 AC 已不在用例表里', 'Scoped ACs are no longer in the spec table'],
  'ck.needs.repoMissing.title': ['目标仓库不在配置里', 'The goal repository is missing from config'],
  'ck.needs.roundLimit.title': ['已达到轮次上限', 'Round cap reached'],
  'ck.needs.ticketLimit.title': ['已达到工单上限', 'Ticket cap reached'],
  'ck.needs.stopped.title': ['目标已停止，等待处置', 'Goal stopped and needs a decision'],
  'ck.needs.acUnknown.title': ['范围内没有可解析的 AC', 'No parseable AC in scope'],
  'ck.needs.ledger.title': ['验证台账待核对', 'Verification ledger needs review'],
  'ck.needs.workflowNode.title': ['工作流节点等待人工决定', 'A workflow node needs a person'],
  'ck.needs.acConfirm.title': ['人工 AC 待确认', 'Manual AC awaiting a verdict'],
  'ck.needs.limitMax': ['上限 {max}', 'cap {max}'],
  'ck.queuedBadge': ['排队', 'Queued'],
  'ck.issues': ['{count} 现象', '{count} issues'],
  'ck.issuesTitle': ['现象', 'Issues'],
  'ck.railEmpty': ['这个筛选下没有目标。', 'No goal matches this filter.'],
  'ck.unlinked.count': ['共 {count} 个工单', '{count} Tickets'],
  'ck.unlinked.hint': ['这些工单不属于任何目标（例如群里没有以「目标：」开头的消息）。点开一条可查看详情并处理；要让它们进入目标列表，请在群里以「目标：」开头重新下达。',
    'These Tickets are not linked to any goal (for example, group messages that did not start with “目标：”). Open one to inspect or act on it.'],
  'ck.unlinked.noGoals': ['还没有目标。群里发送「目标：…」可以创建目标；不属于任何目标的工单列在下方。',
    'No goals yet. Send “目标：…” in the group to create one; Tickets that belong to no goal are listed below.'],
  'ck2.col.goal': ['目标', 'Goal'],
  'ck2.col.ticket': ['工单', 'Ticket'],
  'ck2.col.state': ['状态 · 阶段', 'State · phase'],
  'ck2.col.owner': ['负责人', 'Owner'],
  'ck2.col.activity': ['最近活动', 'Last activity'],
  'ck2.col.todo': ['待办', 'To do'],
  'ck2.count': ['共 {count} 个目标', '{count} goals'],
  'ck2.openGoal': ['打开目标 {id} 的详情抽屉', 'Open the detail drawer for goal {id}'],
  'ck.workspace.back': ['全部目标', 'All goals'],
  'ck.workspace.title': ['目标工作区', 'Goal workspace'],
  'ck2.you': ['你', 'You'],
  'ck2.railNote': ['主入口在群里：发送「目标：…」或「验收 #工单号」，引擎在同一会话里跑。消息须以「目标：」开头才会识别为目标，其他消息按普通工单接单。面板只做查看与干预。',
    'Main entry is the group: send "目标：…" or "验收 #工单号"; the engine runs it in the same conversation. A message must start with “目标：” to be recognized as a goal; anything else becomes a plain Ticket. The panel is for viewing and intervening.'],
  'ck.railLoading': ['读取中…', 'Loading…'],
  // States
  'ck.state.queued': ['排队', 'Queued'],
  'ck.state.bootstrap': ['自举中', 'Bootstrapping'],
  'ck.state.active': ['进行中', 'Active'],
  'ck.state.needs': ['需要你', 'Needs you'],
  'ck.state.stopped': ['已停止', 'Stopped'],
  'ck.state.done': ['已完成', 'Done'],
  'ck.state.blocked': ['卡住', 'Blocked'],
  'ck.mode.loop': ['持续修复', 'Iterative'],
  'ck.mode.delivery': ['单次交付', 'Single delivery'],
  'ck.sheet.goHandle': ['前往处理', 'Go handle'],
  'ck.sheet.moreActions': ['更多操作', 'More actions'],
  'ck.sheet.diagTitle': ['工程台账与诊断', 'Engineering ledger & diagnostics'],
  'ck.sheet.diagHint': ['工作流节点、完整验收台账与运行活动', 'Workflow nodes, full AC ledger & activity'],
  'ck.collab.details': ['协作策略、用量与运行明细', 'Policies, usage & run details'],
  'ck.wf.sites.details': ['查看工作树占用与队列（{count}）', 'Workspace locks & queue ({count})'],
  'ck.owner.implementer': ['实施者', 'Implementer'],
  'ck.owner.reviewer': ['复核者', 'Reviewer'],
  'ck.owner.coordinator': ['协调者', 'Coordinator'],
  'ck.owner.investigator': ['调查者', 'Investigator'],
  'ck.owner.tester': ['测试者', 'Tester'],
  'ck.owner.generalist': ['通用成员', 'Generalist'],
  'ck.lastActive': ['最后活动', 'Last activity'],
  // UI-03: 读取时间是「这屏数据是什么时候读到的」，最近有效推进是「工作最后真的动过是什么时候」。
  'ck.readAt': ['读取于 {at}', 'Read {at}'],
  'ck.stateUpdated': ['状态已更新', 'Updated'],
  // UI-03 停滞：`active` 与 `since` 都由 Host 只读投影给出；客户端只用 `since` 算展示时长，不自己判 24h。
  'ck.stall.row': ['停滞 {hours} 小时 · {stage}', 'Stalled {hours}h · {stage}'],
  'ck.stall.rowNoHours': ['停滞 · {stage}', 'Stalled · {stage}'],
  'ck.stall.sheetStage': ['已停滞 {hours} 小时 · 仍停在「{stage}」阶段', 'Stalled for {hours}h · still in "{stage}"'],
  'ck.stall.sheetRound': ['已停滞 {hours} 小时 · 仍停在第 {round} 轮', 'Stalled for {hours}h · still in round {round}'],
  'ck.stall.sheetNone': ['已停滞 {hours} 小时 · 尚未开始', 'Stalled for {hours}h · not started yet'],
  'ck.stall.sheetNoHours': ['已停滞 · {stage}', 'Stalled · {stage}'],
  'ck.stall.notStarted': ['尚未开始', 'Not started yet'],
  'ck.round': ['第 {round} / {max} 轮', 'Round {round} / {max}'],
  // Lowering `maxRounds` below the round the goal already reached made「第 4 / 2 轮」read like a typo: the cap is
  // reported beside the round instead of pretending the round was rewound.
  'ck.roundCapped': ['第 {round} 轮 · 上限 {max}', 'Round {round} · cap {max}'],
  'ck.roundOnly': ['第 {round} 轮', 'Round {round}'],
  'ck.roundDone': ['第 {round} 轮完成', 'Completed in round {round}'],
  'ck.roundQueued': ['还没开始', 'Not started yet'],
  'ck.ticketsThisRound': ['本轮 {count} 单', '{count} this round'],
  'ck.next': ['下一步', 'Next'],
  'ck.notify.unbound': ['未选择通知群', 'No notification chat selected'],
  'ck.notify.blocked': ['通知群不可用', 'Notification chat unavailable'],
  'ck.notify.label': ['通知群', 'Notification chat'],
  'ck.notify.none': ['不发群通知', 'No group notices'],
  'ck.notify.change': ['选择通知群', 'Choose notification chat'],
  'ck.notify.clear': ['清除通知群', 'Clear notification chat'],
  'ck.notify.bound': ['通知群：{chat}', 'Notifications: {chat}'],
  'ck.notify.hint': ['只列出与仓库 {repo} 绑定的监听群；没有合适的群可到设置→来源绑定。',
    'Only watched chats bound to repository {repo} are listed; bind one in Settings → Source if none fits.'],
  'ck.notify.noChat': ['该仓库还没有绑定监听群，通知不会发送。', 'No watched chat is bound to this repository; notices will not be sent.'],
  'ck.notify.saved': ['已绑定通知群：{chat}', 'Notification chat bound: {chat}'],
  'ck.notify.cleared': ['已清除通知群：本目标不再发送群通知', 'Notification chat cleared: no group notices'],
  // Phases
  'ck.phase.bootstrap': ['自举', 'Bootstrap'],
  'ck.phase.testing': ['测试', 'Testing'],
  'ck.phase.triage': ['拆单', 'Triage'],
  'ck.phase.fixing': ['修复', 'Fixing'],
  'ck.phase.waiting-deploy': ['部署', 'Deploy'],
  'ck.phase.verifying': ['复验', 'Verify'],
  'ck.phase.verdict': ['判定', 'Verdict'],
  'ck.phases': ['阶段', 'Phases'],
  'ck.currentPhase': ['当前阶段：{phase}', 'Current phase: {phase}'],
  'ck.lane.empty': ['空闲', 'Idle'],
  'ck.board.unknownStage': ['阶段待核对', 'Stage unverified'],
  'ck.phase.requirements': ['需求', 'Requirements'],
  'ck.phase.design': ['设计', 'Design'],
  'ck.phase.development': ['开发', 'Development'],
  'ck.phase.delivery': ['交付', 'Delivery'],
  'ck.phase.verification': ['验证', 'Verification'],
  'ck.phase.acceptance': ['验收', 'Acceptance'],
  'ck.phase.review': ['复核', 'Review'],
  'ck.board.unassigned': ['未分配', 'Unassigned'],
  'ck.board.title': ['状态泳道', 'Board'],
  'ck.board.byPhase': ['按阶段 · {count} 条', 'By phase · {count}'],
  'ck.board.group': ['分组方式', 'Group by'],
  'ck.board.phase': ['按阶段', 'By phase'],
  'ck.board.member': ['按成员', 'By member'],
  'ck.board.memberItems': ['{count} 项', '{count} items'],
  'ck.board.memberHistory': ['已完成 {count} 单', '{count} completed'],
  'ck.board.byMember': ['按成员 · {count} 人', 'By member · {count} people'],
  'ck.board.activity': ['动态 {count}', '{count} events'],
  // Actions
  'ck.action.augment': ['补充意见', 'Add a note'],
  'ck.action.negate': ['否定，因为…', 'No, because…'],
  'ck.action.stop': ['叫停', 'Stop'],
  'ck.action.range': ['改范围', 'Change scope'],
  'ck.action.open': ['开', 'Start'],
  'ck.action.opened': ['已开始排队中的目标 {id}。', 'Started queued goal {id}.'],
  'ck.action.cancel': ['取消目标', 'Cancel goal'],
  'ck.action.close': ['收口归档', 'Close and archive'],
  'ck.action.reuse': ['沿用范围建新目标', 'Reuse scope in a new goal'],
  'ck.action.stopTitle': ['叫停这个目标', 'Stop this goal'],
  'ck.action.stopHint': ['叫停后不再派单，在跑的子工单会被请求停止；工单、worktree、证据和 PR 都保留。',
    'Stopping stops new dispatches and asks running sub-Tickets to stop; Tickets, worktrees, evidence and MRs are kept.'],
  'ck.action.stopReason': ['叫停理由', 'Reason'],
  'ck.action.stopPlaceholder': ['例如：范围选错了，先停一下', 'e.g. wrong scope, pause for now'],
  'ck.action.stopped': ['已叫停目标 {id}。', 'Stopped goal {id}.'],
  'ck.action.cancelled': ['已取消目标 {id}。', 'Cancelled goal {id}.'],
  'ck.action.closed': ['已收口归档目标 {id}。', 'Closed goal {id}.'],
  'ck.action.delete': ['删除目标', 'Delete goal'],
  'ck.action.deleteTitle': ['删除这个目标', 'Delete this goal'],
  'ck.action.deleteHint': ['删除会移除目标记录并级联收口其工单（清理本地 worktree/分支，保留远端分支与 PR）、归档工作流台账、关闭协同并清理收件箱与待发通知。不可恢复。',
    'Deleting removes the goal record and cascade-closes its Tickets (local worktree/branch cleaned; remote branch and PR kept), archives the workflow ledger, closes collaboration and clears inbox items and pending notifications. This cannot be undone.'],
  'ck.action.deleteConfirm': ['确认删除', 'Delete'],
  'ck.action.deleteDone': ['已删除目标 {id}', 'Deleted goal {id}'],
  'ck.action.deleteTickets': ['将收口 {count} 张非终态工单（清理本地 worktree/分支，保留远端 PR 与分支）', 'Will close {count} non-terminal Tickets (local worktree/branch cleaned; remote branch and PR kept)'],
  'ck.action.deleteWorkflow': ['将归档工作流台账（{count} 份）', 'Will archive the workflow ledger ({count} ledger)'],
  'ck.action.deleteKeep': ['目标记录移除后不可恢复；工单保留 goalId，队列不再显示该目标。', 'The removed goal record cannot be recovered; Tickets keep goalId and the queue stops showing the goal.'],
  'ck.action.rangeSaved': ['已按新范围生效。', 'Saved the new scope.'],
  // Stopped goals resume through a range change (the stop notice points here), and saying so is the whole point of it.
  'ck.action.rangeResumed': ['已按新范围生效，目标继续跑。', 'Saved the new scope; the goal is running again.'],
  'ck.action.confirmed': ['已记录 {ac}：{result}。', 'Recorded {ac}: {result}.'],
  "ck.review.unavailable": ['当前契约或候选尚未核实，人工决定暂不可用。请先恢复台账并确认当前候选。', 'The contract or candidate is not verified. Restore the ledger and confirm the current candidate before recording a decision.'],
  "ck.review.version": ["适用候选与契约", "Candidate and contract"],
  "ck.review.legacy": ["历史口径 · 无候选版本回执", "Legacy record · no candidate receipt"],
  "ck.review.identity": ["决定由服务端记录为 local-operator（本机共享操作者）。此处不表示独立账号授权。", "The server records local-operator, the shared local operator. This does not represent per-account authorization."],
  "ck.review.effect": ["决定影响", "Decision effect"],
  "ck.review.effectHint": ["本次只记录这一条 AC 的人工结论；目标终点、执行许可与预算仍由 Host 判定。", "Records a human verdict for this AC. The Host still determines the endpoint, execution permission and budget."],
  "ck.review.checked": ["我已核对这里显示的候选、契约与证据", "I checked the candidate, contract and evidence shown here"],
  "ck.review.changed": ["候选或契约已变：当前 {target} · r{revision}。理由保留，请打开当前版本后重新核对。", "Candidate or contract changed: current {target} · r{revision}. Your reason is kept. Open the current version and check again."],
  "ck.review.current": ["打开当前版本", "Open current version"],
  "ck.review.receipt": ["人工决定回执", "Human decision receipt"],
  "ck.review.record": ["服务端记录", "Server record"],
  "ck.review.actor": ["实际操作者", "Recorded operator"],
  "ck.review.at": ["处理时间", "Recorded at"],
  "ck.review.sending": ["正在提交…", "Submitting…"],
  "ck.review.unknown": ["提交结果待核对。保留本次请求和理由，先读取台账；不要建立新的决定。", "Submission result is unknown. Keep this request and reason, and read the ledger before making another decision."],
  "ck.review.notFound": ["本次读取未找到回执。可使用同一请求、同一内容重试，服务端按请求去重。", "No receipt found in this read. Retry the same request with the same content; the server deduplicates it."],
  "ck.review.recheck": ["核对服务端回执", "Check server receipt"],
  "ck.review.legacySaved": ["已记录历史口径结论；该目标没有可回查的候选版本回执。", "Legacy verdict recorded. This goal has no candidate-bound receipt."],
  "ck.review.replayed": ["该请求已处理：显示首次生效回执，本次不是新生效。", "Already handled: showing the first applied receipt; this submission was not applied again."],
  'ck.confirm.title': ['人工 AC 确认', 'Confirm a human AC'],
  'ck.confirm.hint': ['{ac} 判为{result}。写下你查了什么，下一轮会读它。', '{ac} reads as {result}. Say what you checked — the next round reads it.'],
  // The button is an action ("Pass"), the sentence needs the verdict ("passed"); one key cannot serve both.
  'ck.confirm.result.passed': ['通过', 'passed'],
  'ck.confirm.result.failed': ['未达成', 'failed'],
  'ck.confirm.label': ['查了什么', 'What you checked'],
  'ck.confirm.placeholder': ['例：UAT 导出文件里合计行金额与页面一致', 'e.g. the exported total matches the page'],
  'ck.confirm.submit': ['记下并确认', 'Record and confirm'],
  'ck.confirm.cancel': ['取消', 'Cancel'],
  'ck.action.passed': ['通过', 'Pass'],
  'ck.action.failed': ['未达成', 'Fail'],
  'ck.evidence.action': ['请求补证', 'Request evidence'],
  'ck.evidence.title': ['请求补证', 'Request evidence'],
  'ck.evidence.hint': ['{ac} 的补证请求只记录在台账里，下一轮会读它；不会改变 AC 结论、契约或验收结果。', 'Evidence requests for {ac} are recorded in the ledger for the next round; they do not change the AC verdict, contract, or acceptance.'],
  'ck.evidence.effect': ['只记录补证请求', 'Records an evidence request only'],
  'ck.evidence.effectHint': ['不写验证结论，不改变 AC 判定、契约修订或验收结果。', 'Does not record a verdict or change the AC state, contract revision, or acceptance.'],
  'ck.evidence.noteLabel': ['需要补充什么证据（必填）', 'What evidence is needed (required)'],
  'ck.evidence.notePlaceholder': ['例：请补 UAT 导出的合计行截图和日期', 'e.g. attach the UAT export total row and date'],
  'ck.evidence.submit': ['提交补证请求', 'Submit request'],
  'ck.evidence.sending': ['正在提交…', 'Submitting…'],
  'ck.evidence.receiptTitle': ['补证请求已记录', 'Evidence request recorded'],
  'ck.evidence.replayed': ['同一请求已重放，未重复追加记录。', 'Same request replayed; no duplicate record was added.'],
  'ck.evidence.legacySaved': ['补证请求已记录；服务端未返回完整回执，请刷新后查看最新补证请求。', 'Evidence request recorded; the server returned no full receipt. Refresh to see the latest request.'],
  'ck.evidence.changed': ['契约已变为 r{revision} · {target}。请刷新后再请求补证。', 'The contract moved to r{revision} · {target}. Refresh before requesting evidence.'],
  'ck.evidence.refreshFailed': ['补证请求已记录，但刷新页面数据失败：请稍后重新加载。', 'The evidence request was recorded, but refreshing the page data failed. Reload later.'],
  'ck.evidence.note': ['补证说明', 'Evidence needed'],
  'ck.evidence.ac': ['AC', 'AC'],
  'ck.evidence.latestLabel': ['最近补证请求', 'Latest evidence request'],
  'ck.evidence.actor': ['操作者：{actor}', 'By {actor}'],
  'ck.action.specAsk': ['在群里发一次', 'Post to the group'],
  'ck.action.specNudge': ['催规格 MR', 'Nudge the spec MR'],
  'ck.action.specDraft': ['建起草工单', 'Open the spec-drafting ticket'],
  'ck.action.specDrafted': ['已建起草工单，等它合入', 'Drafting ticket opened; waiting for the merge'],
  'ck.action.specDraftedReused': ['起草工单已经在队列里了', 'The drafting ticket is already in the queue'],
  'ck.action.specDraftedRevised': ['起草工单已在队列里：范围变更已追加给它', 'Drafting ticket already queued; the new range went to it as a revision'],
  'ck.action.methodInit': ['方法初始化', 'Initialize method pack'],
  'ck.action.methodInitCreated': ['已建方法初始化工单，等它合入', 'Method-initialization ticket opened; waiting for the merge'],
  'ck.action.methodInitReused': ['方法初始化工单已经在队列里了', 'The method-initialization ticket is already in the queue'],
  'ck.action.methodInitRevised': ['方法初始化工单已在队列里：范围变更已追加给它', 'Method-initialization ticket already queued; the new range went to it as a revision'],
  'ck.action.specAsked': ['已在群里发一次。', 'Posted to the group.'],
  // The same dialog carries the bootstrap note and the spec-MR nudge, so its title cannot name one of them.
  'ck.ask.title': ['复制到群里', 'Copy into the group'],
  'ck.ask.hint': ['需要的话，把这段复制到群里。', 'Copy this into the group if you need to.'],
  'ck.ask.copy': ['复制这句', 'Copy this'],
  'ck.roundBootstrap': ['第 0 轮 · 规格自举', 'Round 0 · bootstrapping'],
  'ck.banner.needs': ['需要你处理', 'Needs you'],
  'ck.action.specNudged': ['已催规格 MR。', 'Nudged the spec MR.'],
  'ck.action.specNudgeDraft': ['已记下催办。面板没有群客户端，请把这句发到群里。', 'Nudge recorded. The panel has no chat client here — post this line in the group.'],
  'ck.action.specNudgeThrottled': ['刚催过，规格也没变：等它合入或改动后再催。', 'Already chased today and the table has not changed; wait for the merge or an edit.'],
  'ck.action.specAskThrottled': ['刚在群里发过：规格没变，等群里确认或改动后再说。', 'Already posted today and the table has not changed; wait for the group to confirm or edit it.'],
  'ck.action.probeDone': ['仓库体检完成：{level}。', 'Repository probe done: {level}.'],
  'ck.action.error': ['操作没有完成：{error}', 'The action did not complete: {error}'],
  // Range form
  'ck.range.title': ['改范围', 'Change scope'],
  'ck.range.scope': ['范围（UC id；收窄时在 UC 后写 AC id）', 'Scope (UC ids; AC ids after a UC narrow it)'],
  'ck.range.env': ['环境', 'Environment'],
  'ck.range.mode': ['模式', 'Mode'],
  'ck.range.maxRounds': ['轮次上限', 'Round cap'],
  'ck.range.maxTickets': ['工单上限', 'Ticket cap'],
  'ck.range.submit': ['保存新范围', 'Save scope'],
  'ck.rounds.title': ['工作流轮次', 'Workflow rounds'],
  'ck.rounds.authorized': ['授权轮次', 'Authorized rounds'],
  'ck.rounds.repoLimit': ['仓库限制', 'Repository cap'],
  'ck.rounds.effective': ['有效轮次', 'Effective rounds'],
  'ck.rounds.used': ['已用轮次', 'Used rounds'],
  'ck.rounds.noRepoLimit': ['未单独配置（最多 20）', 'Not configured separately (maximum 20)'],
  'ck.rounds.open': ['调整授权轮次', 'Adjust authorized rounds'],
  'ck.rounds.hint': ['仅调整轮次；不改 AC、候选或已用计数，不自动恢复停止目标。保存后仍须显式继续返工。', 'Adjust rounds only; ACs, the candidate and used counters stay unchanged. Stopped goals do not resume automatically. Continue rework explicitly after saving.'],
  'ck.rounds.unverified': ['旧授权未核对：读取不补造审计，新的调额需显式授权。', 'Previous authorization is unverified. Reading does not invent an audit; a new adjustment requires explicit authorization.'],
  'ck.rounds.pending': ['轮次事务待核对：保留占用，先核对原请求回执。', 'Round adjustment needs reconciliation. Keep the hold and check the original receipt first.'],
  'ck.rounds.reason': ['调额依据（必填）', 'Reason for adjustment (required)'],
  'ck.rounds.invalid': ['请输入 1–{max} 的整数（且不超过 20）。', 'Enter an integer from 1 to {max} (maximum 20).'],
  'ck.rounds.reasonInvalid': ['请填写 1–500 字的调额依据。', 'Provide a reason of 1–500 characters.'],
  'ck.rounds.save': ['确认授权并保存', 'Authorize and save'],
  'ck.rounds.saving': ['正在保存授权…', 'Saving authorization…'],
  'ck.rounds.saved': ['已保存授权：{before} → {after} 轮', 'Authorization saved: {before} → {after} rounds'],
  'ck.rounds.stale': ['轮次、契约或候选已更新；输入保留，重新核对后再授权。', 'Rounds, the contract or candidate changed. Your input is kept; review the latest snapshot before authorizing.'],
  'ck.rounds.reviewLatest': ['核对最新额度与版本', 'Review latest budget and version'],
  'ck.rounds.unknown': ['结果未知：输入和 requestId 已保留，先查回执，不换键盲重发。', 'Outcome unknown. Input and requestId are kept; check the receipt before resending.'],
  'ck.rounds.check': ['核对原请求回执', 'Check original receipt'],
  'ck.rounds.checking': ['正在核对回执…', 'Checking receipt…'],
  'ck.rounds.absent': ['未发现已生效回执；可用原请求安全重放。', 'No applied receipt found. You may safely replay the original request.'],
  'ck.rounds.recover': ['恢复原请求', 'Recover original request'],
  'ck.rounds.refreshFailed': ['授权已保存；刷新失败，请刷新核对最新页面。', 'Authorization is saved, but refresh failed. Refresh to check the latest view.'],
  'ck.rounds.receipt': ['回执 {id} · {actor} · {at}', 'Receipt {id} · {actor} · {at}'],
  'ck.wf.node.verificationRetry': ['同候选验证可重试；不增加实施轮次，新执行工单仍按原口径计费。', 'Retry verification on the same candidate without another implementation round. A new execution ticket is still charged normally.'],
  'ck.wf.node.retrySaved': ['重试已记录 · {id}', 'Retry recorded · {id}'],
  'ck.range.emptyScope': ['范围留空＝整仓：保存后这个目标会覆盖仓库里的全部 AC，不只是当前范围。',
    'An empty scope means the whole repository: saving widens this goal to every AC in the table, not just the current range.'],
  'ck.range.wholeRepoConfirm': ['我确认按整仓范围保存', 'Save with the whole repository in scope'],
  // Progress
  'ck.progress.title': ['验收证据', 'Acceptance evidence'],
  'ck.progress.total': ['{passed} / {total} AC', '{passed} / {total} AC'],
  'ck.progress.type.unit': ['单测', 'Unit'],
  'ck.progress.type.contract': ['契约', 'Contract'],
  'ck.progress.type.uat': ['UAT', 'UAT'],
  'ck.progress.type.manual': ['人工', 'Manual'],
  'ck.progress.manualPending': ['待人工确认', 'Awaiting a human'],
  'ck.progress.acEvidence': ['人工确认时写下的依据', 'What the person wrote when confirming'],
  'ck.progress.manualEmpty': ['没有待确认的人工 AC。', 'No manual AC is waiting.'],
  'ck.progress.acUnknown': ['证据不足，等待验收', 'No evidence yet; waiting for acceptance'],
  'ck.spec.kind': ['规格', 'Spec'],
  'ck.spec.gaps': ['{count} 条告警', '{count} warnings'],
  'ck.spec.acs': ['{count} 条 AC', '{count} AC'],
  'ck.spec.goalLocalPending': ['待协调 Agent 生成目标专属 AC', 'Goal-specific ACs pending from the coordinating Agent'],
  'ck.spec.version': ['v{version}', 'v{version}'],
  'ck.spec.frozen': ['范围锁定 {count} 条', 'range locked to {count}'],
  'ck.collab.title': ['协作链', 'Collaboration'],
  'ck.collab.working': ['在跑 {id}', 'running {id}'],
  'ck.collab.held': ['持 {count} 单', 'holding {count}'],
  'ck.collab.idle': ['待命', 'idle'],
  'ck.collab.heldHistory': ['持 {count} 单 · 已完成 {history} 单', 'holding {count} · {history} completed'],
  'ck.collab.idleHistory': ['待命 · 已完成 {history} 单', 'idle · {history} completed'],
  'ck.collab.open': ['看看这个成员在干什么', 'See what this member is doing'],
  'ck.goalCollab.title': ['协同与协调者', 'Collaboration'],
  'ck.goalCollab.noneTitle': ['未接入协同', 'No collaboration attached'],
  'ck.goalCollab.noneHint': ['当前没有协同。多个独立调查需要汇总时，执行节点可按 L2 策略申请组队。', 'No team is active. A node can request L2 when independent investigations need synthesis.'],
  'ck.goalCollab.open': ['查看协同', 'Open collaboration'],
  'ck.goalCollab.coordinator': ['协调者', 'Coordinator'],
  'ck.goalCollab.noCoordinator': ['未绑定协调者', 'No coordinator bound'],
  'ck.goalCollab.openInstance': ['查看实例', 'Open instance'],
  'ck.goalCollab.policy': ['策略', 'Policy'],
  'ck.goalCollab.policyNone': ['策略全关', 'All policies off'],
  'ck.goalCollab.policy.autoStart': ['自动启动', 'Auto-start'],
  'ck.goalCollab.policy.autoRun': ['自动运行', 'Auto-run'],
  'ck.goalCollab.policy.autoDispatch': ['自动派单', 'Auto-dispatch'],
  'ck.goalCollab.policy.autoAcceptConclusion': ['自动验收结论', 'Auto-accept conclusion'],
  'ck.goalCollab.policy.autoWake': ['自动唤醒', 'Auto-wake'],
  'ck.goalCollab.policy.autoAdopt': ['自动采用 {scope}', 'Auto-adopt {scope}'],
  'ck.goalCollab.adopt.ordinary': ['普通调整', 'ordinary'],
  'ck.goalCollab.adopt.initial': ['初始计划', 'initial'],
  'ck.goalCollab.counts': ['任务 {open}/{total} 未收尾 · 实例 {instances} 个', '{open}/{total} tasks open · {instances} instances'],
  'ck.goalCollab.observation': ['观察 {count}/{threshold}', 'Observation {count}/{threshold}'],
  'ck.goalCollab.observationPrompt': ['仅提示 · 不构成授权', 'Prompt only · does not authorize'],
  'ck.goalCollab.latestEvent': ['最近事件', 'Latest event'],
  'ck.goalCollab.latestConclusion': ['最近结论', 'Latest conclusion'],
  'ck.goalCollab.noEvents': ['暂无事件', 'No events yet'],
  'ck.goalCollab.noConclusion': ['暂无结论包', 'No conclusion yet'],
  'ck.goalCollab.status.preparing': ['组队中', 'Preparing'],
  'ck.goalCollab.status.active': ['进行中', 'Active'],
  'ck.goalCollab.status.paused': ['已暂停', 'Paused'],
  'ck.goalCollab.status.closed': ['已关闭', 'Closed'],
  'ck.goalCollab.instance.planned': ['待激活', 'Planned'],
  'ck.goalCollab.instance.idle': ['待命', 'Idle'],
  'ck.goalCollab.instance.running': ['运行中', 'Running'],
  'ck.goalCollab.instance.waiting': ['等待中', 'Waiting'],
  'ck.goalCollab.instance.handoff': ['交接中', 'Handoff'],
  'ck.goalCollab.instance.exited': ['已退出', 'Exited'],
  'ck.goalCollab.instance.needs-reassignment': ['待改派', 'Needs reassignment'],
  'ck.goalCollab.instance.missing': ['实例缺失', 'Missing'],
  'ck.goalCollab.usage': ['协调者用量', 'Coordinator usage'],
  'ck.goalCollab.budgetTokens': ['token {used}', 'tokens {used}'],
  'ck.goalCollab.budgetRuns': ['运行 {used}{max}', '{used}{max} runs'],
  'ck.goalCollab.latestRun': ['最近运行', 'Latest run'],
  'ck.goalCollab.run.none': ['暂无运行', 'No runs yet'],
  'ck.goalCollab.run.running': ['运行中', 'Running'],
  'ck.goalCollab.run.succeeded': ['已完成', 'Succeeded'],
  'ck.goalCollab.run.failed': ['失败', 'Failed'],
  'ck.goalCollab.run.tokens': ['{tokens} tokens', '{tokens} tokens'],
  'ck.goalCollab.recentEvents': ['事件', 'Events'],
  'ck.goalCollab.tasks': ['成员任务', 'Member tasks'],
  'ck.goalCollab.noTasks': ['暂无计划任务', 'No plan tasks'],
  'ck.goalCollab.recentConclusions': ['结论包', 'Conclusions'],
  'ck.goalCollab.eventOccurrences': ['×{count}', '×{count}'],
  'ck.goalCollab.task.planned': ['待安排', 'Planned'],
  'ck.goalCollab.task.waiting': ['等待前置', 'Waiting'],
  'ck.goalCollab.task.ready': ['就绪', 'Ready'],
  'ck.goalCollab.task.active': ['进行中', 'Active'],
  'ck.goalCollab.task.succeeded': ['已完成', 'Succeeded'],
  'ck.goalCollab.task.failed': ['失败', 'Failed'],
  'ck.goalCollab.task.stopped': ['已停止', 'Stopped'],
  'ck.goalCollab.task.obsolete': ['已作废', 'Obsolete'],
  'ck.goalCollab.conclusion.submitted': ['待验收', 'Submitted'],
  'ck.goalCollab.conclusion.accepted': ['已验收', 'Accepted'],
  'ck.goalCollab.conclusion.rejected': ['已退回', 'Rejected'],
  'ck.goalCollab.event.pending': ['待处理', 'Pending'],
  'ck.goalCollab.event.done': ['已记录', 'Done'],
  'ck.goalCollab.event.delivered': ['处理中', 'Delivered'],
  'ck.members.title': ['协作成员', 'Collaborators'],
  'ck.members.hint': ['这些成员参与了这个目标；点开是为了看它手里有什么，不是切换身份。', 'These members take part in this goal; opening this is about what they hold, not switching identity.'],
  'ck.members.close': ['关闭成员列表', 'Close the member list'],
  'ck.collab.round': ['第 {round} / {max} 轮', 'Round {round} / {max}'],
  // Conditions
  'ck.conditions.title': ['完成条件', 'Done when'],
  'ck.conditions.empty': ['后端还没有给出完成条件。', 'The backend has not proposed done-when conditions yet.'],
  'ck.conditions.readonly': ['只读', 'Read-only'],
  'ck.conditions.hint': ['由后端判定；点开证据可查看对应 AC 台账或工单。', 'Decided by the backend; open evidence to inspect the AC ledger or Ticket.'],
  'ck.conditions.moreEvidence': ['展开其余 {count} 条证据', 'Show {count} more evidence items'],
  'ck.condition.met': ['已达成', 'Met'],
  'ck.condition.waiting': ['进行中', 'In progress'],
  'ck.condition.unmet': ['未达成', 'Not met'],
  'ck.condition.unknown': ['证据不足', 'No evidence'],
  // Tickets
  'ck.tickets.title': ['工单', 'Tickets'],
  'ck.tickets.empty': ['这个目标还没有工单。', 'This goal has no Tickets yet.'],
  'ck.tickets.open': ['打开工单 {id}', 'Open Ticket {id}'],
  // Composer / activity
  'ck.composer.human': ['人', 'You'],
  'ck.composer.history': ['看全部修改意见', 'All corrections'],
  'ck.composer.corrections': ['已记 {count} 条 correction', '{count} corrections logged'],
  'ck.composer.empty': ['群里还没有新消息，有问题直接写在下面', 'Nothing new in the group yet — write below if something is off'],
  'ck.composer.hint': ['默认继续 · 有异议再说', 'Continue by default; speak up if it is wrong'],
  'ck.composer.channel': ['群内通道', 'Group channel'],
  'ck.package.open': ['成果包', 'Deliverable package'],
  'ck.package.hint': ['按 AC 逐行列要求、结论与证据，可复制给人验收。', 'Requirements, verdict and evidence per AC — copy it for a person to accept.'],
  'ck.package.title': ['成果包', 'Deliverable package'],
  'ck.package.want': ['要求', 'Requirements'],
  'ck.package.done': ['达成', 'Met'],
  'ck.package.evidence': ['证据', 'Evidence'],
  'ck.package.scope': ['范围：{scope}', 'Scope: {scope}'],
  'ck.package.acs': ['AC {passed} / {total}', 'AC {passed} / {total}'],
  'ck.package.usedTokens': ['本轮已用 {tokens} tokens（{runs} 次执行上报）', 'Used {tokens} tokens this goal ({runs} runs reported)'],
  'ck.package.round': ['第 {round} / {max} 轮', 'Round {round} / {max}'],
  'ck.package.met': ['已达成 {count} 条完成条件', '{count} conditions met'],
  'ck.package.other': ['其他', 'Other'],
  'ck.package.noEvidence': ['还没有证据链接。', 'No evidence links yet.'],
  'ck.package.sources': ['逐条 AC 的出处', 'Where each AC was proven'],
  'ck.package.sourceTicket': ['{ac} · 工单 {ticket}', '{ac} · Ticket {ticket}'],
  'ck.package.sourceTicketFailed': ['{ac} · 工单 {ticket}（未通过）', '{ac} · Ticket {ticket} (failed)'],
  'ck.package.sourceManual': ['{ac} · 人工确认', '{ac} · Confirmed by a person'],
  'ck.package.checklist': ['逐 AC 验收清单', 'Per-AC acceptance checklist'],
  'ck.package.ac': ['编号', 'AC'],
  'ck.package.requirement': ['要求', 'Requirement'],
  'ck.package.verdict': ['结论', 'Verdict'],
  'ck.package.evidenceCol': ['证据', 'Evidence'],
  'ck.package.copy': ['复制验收清单', 'Copy checklist'],
  'ck.package.meta': ['过程信息（轮次与预算）', 'Process details (rounds & budget)'],
  'ck.package.openAc': ['打开 {ac} 台账', 'Open {ac} ledger'],
  'ck.package.openTicket': ['打开工单 {ticket}', 'Open Ticket {ticket}'],
  'ck.package.state.met': ['已达成', 'Met'],
  'ck.package.state.unmet': ['未达成', 'Not met'],
  'ck.package.state.waiting': ['待达成', 'Waiting'],
  'ck.package.state.unknown': ['待核对', 'Needs review'],
  'ck.package.noAcs': ['当前范围没有可列出的 AC。', 'No ACs in the current scope.'],
  'ck.composer.title': ['给目标补充意见', 'Add a note to the goal'],
  'ck.composer.augment': ['补充', 'Add'],
  'ck.composer.negate': ['否定', 'Negate'],
  'ck.composer.presetContinue': ['默认继续，有异议再说', 'Keep going unless you object'],
  'ck.composer.presetNegate': ['不对，因为…', 'No — because…'],
  'ck.composer.placeholder': ['不对，因为…（写清理由，下一轮生效）', 'No, because… (say why; it applies next round)'],
  'ck.composer.placeholderAugment': ['补充意见…（写清要延展的范围，下一轮生效）', 'Add a note… (say what to extend; it applies next round)'],
  'ck.composer.placeholderStopped': ['不对，因为…（目标已叫停，改范围恢复后下一轮生效）', 'No, because… (the goal is stopped; it applies after 改范围 resumes it)'],
  'ck.composer.send': ['记一条', 'Record'],
  'ck.composer.disabled': ['目标已收口，不能再补充：要改就沿用范围开新目标。', 'The goal is closed; to change it, reuse the scope as a new goal.'],
  // §13.3: stopped is resumable, and the host still records corrections on a stopped goal (its projection advertises
  // `correction.create`) — closing the composer here hid an action the group entrance kept accepting.
  'ck.composer.stopped': ['目标已叫停：意见照记，改范围（会恢复目标）后下一轮生效。', 'The goal is stopped: notes are still recorded and apply to the next round once a range change resumes it.'],
  'ck.composer.saved': ['已记下，下一轮生效。', 'Recorded; it applies next round.'],
  'ck.composer.savedStopped': ['已记下；目标已叫停，改范围恢复后下一轮才生效。', 'Saved; the goal is stopped, so it applies to the next round after a range change resumes it.'],
  'ck.composer.duplicate': ['这条刚才已经记下了，下一轮同样生效。', 'That one is already recorded and applies next round too.'],
  'ck.comment.title': ['给目标补充意见', 'Add a note to the goal'],
  'ck.comment.hint': ['补充会延展当前范围；否定需要写清理由，下一轮生效。', 'Additions widen the current scope; objections need a reason and apply next round.'],
  'ck.comment.kind': ['意见类型', 'Note kind'],
  'ck.comment.send': ['记下意见', 'Record note'],
  'ck.comment.history': ['历史意见（{count}）', 'Earlier notes ({count})'],
  'ck.comment.empty': ['还没有意见记录。', 'No notes recorded yet.'],
  'ck.comment.stopped': ['目标已叫停：意见照记，改范围恢复后下一轮生效。', 'The goal is stopped: notes are still recorded and apply after a range change resumes it.'],
  'ck.comment.done': ['目标已收口，不能再补充：要改就沿用范围开新目标。', 'The goal is closed and cannot take notes; reuse its scope to start a new goal.'],
  'ck.done.next': ['目标已收口', 'Goal closed'],
  'ck.activity.title': ['群内动态', 'Group activity'],
  'ck.activity.empty': ['还没有动态。', 'No activity yet.'],
  'ck.activity.augment': ['补充', 'Note'],
  'ck.activity.negate': ['否定', 'Rejected'],
  // Banners
  'ck.banner.queued': ['等待当前收敛目标', 'Waiting for the current converging goal'],
  'ck.banner.queuedBlockedBy': ['同仓已有 {id} 在收敛：等它收尾或叫停后，这张目标会自动开始；那之前页头不给「开」，免得点了被拒。',
    'Another goal in this repository ({id}) is converging: this one starts automatically once it closes; until then there is no 开 here, because the host would reject it.'],
  'ck.banner.queuedHint': ['全局一次只派发一张目标工单。轮到这个目标时才进入自举或第 1 轮。',
    'One goal Ticket is dispatched at a time; this goal starts bootstrapping or round 1 when its turn comes.'],
  'ck.banner.bootstrap': ['缺规格说明：先在群里确认 AC，再进入收敛', 'Missing spec: confirm the AC list in the group before converging'],
  'ck.banner.bootstrapHint': ['仓库里没有这份 UC 的 AC 表时，系统不会跳过，也不会凭空验收。',
    'When the repository has no AC table for this UC, nothing is skipped and nothing is accepted on faith.'],
  'ck.banner.blocked': ['需要你处理', 'You are needed'],
  'ck.stop.badge': ['已叫停', 'Stopped'],
  'ck.stop.title': ['目标已停，资产保留', 'Stopped; the assets stay'],
  'ck.stop.lede': ['停止派单；在跑的工单请求停止；已开的 MR 与 CI 继续观察。想继续就点「恢复目标」原地接着跑，或改范围；不会新建目标。', 'No new tickets are dispatched; a running Ticket is asked to stop; open MRs and CI keep being watched. To continue, resume this goal in place or change the range; a new goal is not created.'],
  'ck.action.resume': ['恢复目标', 'Resume goal'],
  'ck.action.resumed': ['目标已恢复。', 'Goal resumed.'],
  'ck.stop.tickets': ['工单', 'Tickets'],
  'ck.stop.ticketsValue': ['{count} 张，进程与 worktree 不动', '{count} kept, processes and worktrees untouched'],
  'ck.stop.worktree': ['worktree', 'worktree'],
  'ck.stop.worktreeValue': ['保留，可直接接手', 'Kept, ready to pick up'],
  'ck.stop.ci': ['MR 与 CI', 'MR and CI'],
  'ck.stop.ciValue': ['继续观察，不主动关闭', 'Still watched, never closed for you'],
  'ck.stop.kept': ['保留', 'Kept'],
  'ck.stop.note': ['叫停时范围内 {total} 条 AC 有 {passed} 条通过证据；{uncovered} 条未覆盖，不判失败，留到下一个目标。', 'When it stopped, {passed} of {total} ACs had passing evidence; {uncovered} uncovered, not judged failed — left for the next goal.'],
  'ck.done.title': ['目标已完成', 'Goal completed'],
  'ck.done.lede': ['范围内 AC 都有通过证据，目标已收口。想复用这份规格范围可以新建目标，原目标保持只读。', 'Every AC in scope has passing evidence, and the goal is closed. Reuse the same scope in a new goal; this one stays read-only.'],
  'ck.banner.stopped': ['已叫停：{reason}', 'Stopped: {reason}'],
  'ck.banner.stoppedAt': ['叫停于 {at}', 'Stopped {at}'],
  'ck.banner.stoppedNoReason': ['已停止，未记录理由。', 'Stopped without a recorded reason.'],
  'ck.boot.title': ['规格自举', 'Bootstrapping specs'],
  'ck.boot.headline': ['先起草用例规格，再进入收敛', 'Draft the use-case spec, then converge'],
  'ck.boot.lede': ['本范围在仓库里没有 {scope} 的 AC 表。系统不会跳过，也不会凭空验收：先起草规格、群里确认内容、按仓库规则合入，再开始第 1 轮。',
    'This scope has no AC table in {scope}. Nothing is skipped or invented: draft the spec, confirm it in the group, merge it the way the repo allows, then round 1 starts.'],
  'ck.boot.step.draft': ['建起草工单', 'Draft ticket'],
  'ck.boot.step.group': ['群里确认 AC', 'Confirm in the group'],
  'ck.boot.step.merge': ['规格 MR 合入', 'Spec MR merged'],
  'ck.boot.step.loop': ['转收敛 · 第 1 轮', 'Converging · round 1'],
  'ck.boot.stepDraftHint': ['还没建，点下面的「建起草工单」', 'Not created yet'],
  'ck.boot.stepGroupHint': ['把拟定的 AC 发到群里，等人回「收到」或提修改', 'Send the drafted AC to the group'],
  'ck.boot.stepGroupDone': ['群里已回「收到」，内容按发出去的那版执行', 'The group acknowledged it'],
  'ck.boot.stepMergeHint': ['按仓库规则合入后记录路径、版本与 digest', 'Merge per the repo rules'],
  'ck.boot.stepMergeDone': ['已合入 {path}（版本 {digest}）', 'Merged: {path} ({digest})'],
  'ck.boot.stepLoopHint': ['规格合入后同一目标转收敛，范围锁定并开始测试与拆单', 'Same goal turns into convergence'],
  'ck.boot.psTitle': ['群里要确认的 {count} 条 AC', 'AC the group must confirm: {count}'],
  'ck.boot.psHint': ['只列范围里的编号；内容以起草工单为准', 'Ids from the scope only'],
  'ck.boot.psMore': ['另有 {count} 条不在卡上', '{count} more not on this card'],
  'ck.boot.psItem': ['待起草工单写出标题', 'title comes with the draft'],
  'ck.boot.foot': ['标「人工」的 AC 由人在群里确认；其余按证据类型自动验。确认的是内容，不是文件。',
    'Human ACs are confirmed in the group; the rest verify by evidence type.'],
  'ck.boot.worker': ['执行者', 'Executor'],
  'ck.boot.pathUnknown': ['规格路径待定', 'spec path pending'],
  'ck.boot.scopeUnknown': ['这个范围', 'this scope'],
  'ck.banner.specMissing': ['规格文件不存在：{path}', 'Spec file is missing: {path}'],
  'ck.banner.specParse': ['规格解析失败：{where}', 'Spec could not be parsed: {where}'],
  'ck.banner.retryDetect': ['重新检测', 'Detect again'],
  'ck.banner.offline': ['宿主断开，目标数据停在最后一次读取。动作在恢复前会失败。',
    'The host is unreachable; goal data is the last good read. Actions fail until it is back.'],
  'ck.unsupported.title': ['目标接口未就绪', 'Goal API not available yet'],
  'ck.unsupported.hint': ['当前宿主还没有 `GET engine/goals`。升级或重新启用插件后再试；其余页面不受影响。',
    'This host has no `GET engine/goals` yet. Upgrade or re-enable the plugin; the other pages still work.'],
  'ck.empty.title': ['还没有目标', 'No goals yet'],
  'ck.empty.hint': ['目标从群里开始：发一条以「目标：」开头的消息，面板回一张确认卡，回「开」才真正执行。也可以先在这里起草。',
    'Goals start in the group: a message beginning with 目标： gets a confirmation card, and only 开 really starts it. You can draft one here too.'],
  'ck.empty.step.scope.title': ['说清范围', 'State the scope'],
  'ck.empty.step.scope.hint': ['用例编号或交付范围，加上仓库与环境。', 'Use-case ids or the delivery scope, plus repository and environment.'],
  'ck.empty.step.done.title': ['确认完成条件', 'Agree on done'],
  'ck.empty.step.done.hint': ['修复已部署且 AC 都有证据，或 PR 检查全绿。', 'The fix is deployed with every AC evidenced, or the PR checks are green.'],
  'ck.empty.step.intervene.title': ['只在需要时介入', 'Step in only when needed'],
  'ck.empty.step.intervene.hint': ['叫停、否决定向、补人工 AC 才需要你。', 'Stopping, redirecting and confirming manual ACs are the only times it needs you.'],
  // Repo probe
  'ck.probe.title': ['展开仓库体检', 'Repository probe'],
  'ck.probe.run': ['体检仓库', 'Probe repository'],
  'ck.probe.level': ['规格级别：{level}', 'Spec level: {level}'],
  'ck.probe.gaps': ['缺口', 'Gaps'],
  'ck.probe.next': ['下一步：{next}', 'Next: {next}'],
  'ck.probe.method': ['方法：{profile}（{mode}）· 风险 {risk} · digest {digest}', 'Method: {profile} ({mode}) · risk {risk} · digest {digest}'],
  'ck.probe.methodGaps': ['方法缺口 {count} 条', '{count} method gap(s)'],
  // Queue drawer
  'ck.queue.title': ['执行队列', 'Execution queue'],
  'ck.queue.close': ['关闭队列', 'Close queue'],
  // Ticket drawer
  'ck.ticket.close': ['关闭工单详情', 'Close Ticket detail'],
  // New goal
  'ck.new.title': ['新建目标', 'New goal'],
  'ck.new.kicker': ['群内确认卡', 'Group confirmation card'],
  'ck.new.objective': ['目标', 'Objective'],
  'ck.new.objectivePlaceholder': ['一句话说清要达成的结果', 'One sentence on the outcome'],
  'ck.new.repo': ['仓库', 'Repository'],
  'ck.new.notify': ['通知群', 'Notification chat'],
  'ck.new.notifyNone': ['不发群通知', 'No group notices'],
  'ck.new.notifyHint': ['目标进展与待决定事项会通知到所选群。', 'Goal progress and decisions waiting on you will be sent to the selected chat.'],
  'ck.new.notifyNoChat': ['该仓库在设置里还没有绑定监听群；可先创建后再在目标页绑定。',
    'No watched chat is bound to this repository yet; create the goal and bind one on its page.'],
  'ck.new.env': ['环境', 'Environment'],
  'ck.new.scope': ['范围（UC id；收窄时在 UC 后写 AC id）', 'Scope (UC ids; AC ids after a UC narrow it)'],
  'ck.new.mode': ['模式', 'Mode'],
  'ck.new.maxRounds': ['轮次上限', 'Round cap'],
  'ck.new.maxTickets': ['工单上限', 'Ticket cap'],
  'ck.new.draft': ['查看确认卡', 'Review card'],
  'ck.new.drafting': ['正在起草规格…', 'Drafting the spec…'],
  'ck.new.drafted': ['规格草稿', 'Drafted spec'],
  'ck.new.level': ['级别：{level}', 'Level: {level}'],
  'ck.new.notSent': ['面板预览 · 未发到群', 'Panel preview · not sent to the group'],
  'ck.new.from': ['沿用 {id} 的范围：证据可参考原目标', 'Reuses the scope of {id}: its evidence is the reference'],
  // §13.3: 新增范围走新目标并链接原目标证据 — after the card closes, the new goal itself has to say where it came from.
  'ck.fromGoal': ['沿用自 {id}', 'Reused from {id}'],
  'ck.new.spec': ['用例规格', 'Use-case spec'],
  'ck.new.conditions': ['完成条件', 'Done when'],
  'ck.new.specNone': ['这个仓库还没有 AC 表：先按交付型自举，草稿工单会起草一份', 'No AC table yet: this starts in delivery mode and the first ticket drafts one'],
  'ck.new.specError': ['规格解析失败', 'Spec parse failed'],
  'ck.new.ledger':['变更台账','Change ledger'],
  'ck.new.restored':['已恢复','Restored'],
  'ck.new.unresolved':['恢复未确认，请核对资源归属','Restoration unconfirmed. Check ownership.'],
  'ck.recap.title':['本次验收复盘','Inspection recap'],
  'ck.recap.scope':['仅列本次条件，不代表外部事项已完成','Limited to these checks. External completion is not implied.'],
  'ck.recap.partial':['未全部通过','Incomplete'],
  'ck.recap.release':['资源已释放','Resources released'],
  'ck.recap.held':['资源释放未确认','Release unconfirmed'],
  'ck.inspect.invalid':['原始证据缺失或校验失败，验收已阻塞','Missing or invalid evidence blocks acceptance'],
  'ck.inspect.recheck':['复核原报告','Recheck report'],
  'ck.inspect.missing':['核对缺失证据','Check missing evidence'],
  'ck.inspect.recover':['重新核对恢复冲突','Recheck recovery conflict'],
  'ck.inspect.checked':['复核已结束，请查看证据和恢复状态','Recheck finished. Review evidence and recovery.'],
  'ck.inspect.proof':['检查结果与证据','Checks and evidence'],
  'ck.inspect.pass':['通过','Passed'],
  'ck.inspect.fail':['未通过','Failed'],
  'ck.new.planner':['由 Agent 根据目标与已声明的非敏感材料规划验收（发送至配置的模型）','Plan acceptance using the objective and declared non-sensitive sources sent to the configured model'],
  'ck.new.changes':['授权执行本次预览所列变更、保留项和恢复操作','Authorize changes, retention and restoration in this preview'],
  'ck.new.responseOnly': ['服务响应预期值（默认只读）','Expected response (read-only by default)'],
  'ck.new.uat': ['授权本目标执行本地 Agent UAT', 'Authorize local Agent UAT for this goal'],
  'ck.new.uatRoles': ['仅限声明的只读环境','Declared read-only environments only'],
  'ck.new.acceptOnly': ['仅验收 配置的候选分支，逐条实测，不开发、不推送、不等部署', 'Test the selected branch only, without implementation, push or deployment'],
  'ck.new.taskMap': ['来源事项验收清单（可选 JSON，含任务版本和 UC/AC）', 'Optional source checklist JSON with revision and UC/AC'],
  'ck.task.passed': ['实测通过', 'Verified'],
  'ck.task.reference': ['历史证据，需复验', 'Historical evidence, retest required'],
  'ck.task.missing': ['缺少证据', 'Missing evidence'],
  'ck.task.blocked': ['阻塞或待核对', 'Blocked or pending review'],
  'ck.task.defect': ['发现缺陷，待修复复验', 'Defect, fix and retest'],
  'ck.task.excluded': ['已排除', 'Excluded'],
  'ck.task.review': ['验收清单 · 仍需核对来源事项版本', 'Acceptance checklist · verify the source task revision at the source'],
  'ck.new.uatIds': ['授权的 UAT AC 编号（逗号分隔）', 'Authorized UAT AC IDs (comma-separated)'],
  'ck.new.uatData': ['专用测试数据标识或相对路径，请勿填写凭据', 'Test data identifier or relative path. Never enter credentials.'],
  'ck.new.samples': ['允许按本次范围通过正式接口准备专用样本（独立工单）', 'Allow a separate ticket to prepare scoped samples via official APIs'],
  'ck.new.remaining': ['按来源清单自动选择剩余 AC', 'Select remaining ACs from source checklist'],
  'ck.new.reused': ['复用已通过的 AC', 'Reused passing ACs'],
  'ck.new.uatInvalid': ['请核对 AC 编号和测试数据引用。仅允许标识或相对路径，不能包含密钥、空格或上级目录。', 'Check the AC IDs and data reference. Use identifiers or relative paths without secrets, spaces or parent directories.'],
  'ck.new.uatBlocked': ['本地 UAT 预检未通过，请根据提示返回修改。', 'Local UAT preflight failed. Go back to correct the listed issues.'],
  'ck.new.caps': ['预计 {rounds} 轮内、最多 {tickets} 单；到上限就交回给人', 'Up to {rounds} rounds and {tickets} tickets; then it comes back to you'],
  // §13.6「会自动触发的合并/部署有哪项列哪项」: state the automation the group is agreeing to, not just the caps.
  'ck.new.auto': ['合入：{merge} · 验收：{acceptance}', 'Merge: {merge} · Acceptance: {acceptance}'],
  'ck.new.autoMergeOn': ['执行器绿灯自动合并', 'merged on green by the executor'],
  'ck.new.autoMergeOff': ['人工合并', 'merged by a person'],
  'ck.new.autoDeployed': ['部署 UAT 后算过', 'deployed to UAT'],
  'ck.new.autoMerged': ['合入即算过', 'merged'],
  'ck.new.mrReady': ['MR 必需检查通过后停止', 'Stop after required MR checks pass'],
  'ck.scopeNone': ['沿用仓库的规格范围', 'Follows the repository spec'],
  'ck.new.conflicts': ['冲突', 'Conflicts'],
  'ck.new.reportTitle': ['合格线材料（够不够由你判断）', 'Material to judge (the call is yours)'],
  'ck.new.reportUcs': ['覆盖 UC：{count} 个', 'Use cases covered: {count}'],
  'ck.new.reportTypes': ['按证据类型：{types}', 'By evidence type: {types}'],
  'ck.new.reportManual': ['范围内人工 AC {count} 条，要人在群里确认', '{count} in scope are 人工: a person confirms them in the group'],
  'ck.new.acsTotal': ['共 {count} 条 AC（草稿可改）', '{count} ACs in total (the draft can change)'],
  'ck.new.acsCount': ['{count} 条', '{count} items'],
  'ck.new.acsMore': ['共 {count} 条 AC，卡片列出前 12 条', '{count} ACs in all; the card lists the first 12'],
  // §13.6: the card shows the whole table as material to judge, but only the scope's rows are frozen by this goal.
  'ck.new.acScopeHint': ['上表是整份规格；标「范围内」的才是本目标冻结判定的 AC，其余列出来供你判断规格是否够用。', 'The table is the whole spec; only rows marked 范围内 are frozen by this goal — the rest are here so you can judge whether the spec is sufficient.'],
  'ck.new.acInScope': ['范围内', 'In scope'],
  'ck.new.acOutScope': ['范围外', 'Not in scope'],
  'ck.new.gaps': ['缺口', 'Gaps'],
  // §13.6: a bootstrap card says what happens next, not just what is missing — the group confirms that path too.
  'ck.new.bootstrap': ['自举：缺的 AC 表由起草工单补；写出后群里先确认前 12 条 AC，规格合入集成分支后同一目标转收敛（第 1 轮开始，不新建目标）。', 'Bootstrap: a drafting ticket fills the missing table; the group confirms the first 12 ACs, and once the spec merges the same goal starts converging (round 1) — no new goal.'],
  'ck.new.none': ['无', 'none'],
  'ck.new.start': ['确认启动', 'Start'],
  'ck.new.back': ['返回修改', 'Edit again'],
  'ck.new.required': ['目标和仓库必填，目标至少 2 个字。', 'The objective (2+ characters) and a repository are required.'],
  'ck.new.scopeHint': ['可以留空：系统会按目标描述自动匹配仓库里已有的 UC 标题，匹配到就按该范围做，匹配不到则按交付型处理（现有规格不计入本目标）。也可以手填 UC/AC 编号，逗号分隔，收窄就写在 UC 后面；无规格的仓库留空自举。', 'Can be left empty: the objective is matched against existing UC titles automatically; a hit becomes the scope, and no hit is treated as Delivery (existing specs do not count against this goal). You can also enter UC/AC ids by hand, comma-separated, with AC ids after their UC. A repository without specs stays empty to bootstrap.'],
  'ck.new.scopeMatch': ['已按目标自动匹配规格：{hits}（范围可改）', 'Matched specs automatically from the objective: {hits} (scope is editable)'],
  'ck.new.scopeMatchDelivery': ['没有匹配到现有规格，按交付型处理：现有 UC/AC 不计入本目标，按合并与部署验收。', 'No existing spec matched; treated as Delivery: existing UCs/ACs do not count against this goal, and it is accepted by merge and deploy.'],
  'ck.new.scopeHintDelivery': ['交付型可以留空范围：现有 UC/AC 不计入本目标，按合并与部署验收；只有需要按已有 UC/AC 验收时才填范围。', 'Delivery may leave scope empty: existing UCs/ACs are not part of this goal; it is accepted by merge and deploy. Name a scope only when existing UCs/ACs are what you want verified.'],
  'ck.new.deliveryBasis': ['交付型：不逐条核对 AC，按合并与部署验收', 'Delivery: ACs are not verified one by one; accepted by merge and deploy'],
  'ck.new.goalLocalBasis': ['交付型：协调 Agent 分析需求并生成目标专属验收条件，再进入组队、开发、复核、验证与交付', 'Delivery: the coordinating Agent drafts goal-specific acceptance criteria before teaming, implementation, review, verification and delivery'],
  'ck.new.goalLocalScope': ['未限定现有 UC/AC（协调 Agent 生成目标专属验收条件）', 'No existing UCs/ACs restricted (the coordinating Agent drafts goal-specific acceptance criteria)'],
  'ck.new.scopeDelivery': ['未限定（交付型，按合并与部署验收）', 'Unrestricted (delivery: accepted by merge and deploy)'],
  'ck.new.started': ['已启动目标 {id}。', 'Started goal {id}.'],
  'ck.new.failed': ['没有启动：{error}', 'Not started: {error}'],
  'ck.new.autonomy': ['自主推进', 'Autonomous run'],
  'ck.new.autonomyHint': ['自动确认范围、绑定候选并记录复核和闸门证据。交付终点见确认卡。遇到额度上限、业务歧义、环境故障或人工 AC 时暂停。', 'Confirms scope, binds candidates and records evidence. See the confirmation card for the delivery endpoint. Limits, ambiguity, environment failures and manual ACs pause progress.'],
  'ck.new.preflight': ['自主推进预检', 'Autonomy preflight'],
  'ck.new.preflightBlocked': ['预检有阻断项：先按提示修复配置，或取消「自主推进」后再启动。', 'Preflight has blockers: fix the reported configuration, or turn off Autonomous run before starting.'],
  'ck.new.method': ['方法', 'Method'],
  'ck.new.methodModeEnforce': ['enforce（强制）', 'enforce (blocking)'],
  'ck.new.methodModeShadow': ['shadow（仅告警）', 'shadow (warn only)'],
  'ck.new.methodDigest': ['digest {digest}', 'digest {digest}'],
  'ck.new.risk': ['风险：{risk}', 'Risk: {risk}'],
  'ck.new.allowHighRisk': ['允许高风险自主推进', 'high-risk autonomy allowed'],
  'ck.new.specs': ['SPEC 列表', 'SPEC list'],
  'ck.new.specsNone': ['legacy ac-table：无 SPEC 列表', 'Legacy ac-table: no SPEC list'],
  'ck.new.specRow': ['{path} · v{version} · {status} · 风险 {risk}', '{path} · v{version} · {status} · risk {risk}'],
  'ck.new.scenarios': ['场景', 'Scenarios'],
  'ck.new.scenariosMore': ['共 {count} 个场景，卡片列出前 12 个', '{count} scenarios in all; the card lists the first 12'],
  'ck.new.checks': ['适用检查', 'Applicable checks'],
  'ck.new.checksNone': ['未配置文件检查', 'No method checks configured'],
  'ck.new.pending': ['未决/缺口', 'Pending / gaps'],
  'ck.new.pendingNone': ['无未决项', 'No pending items'],
  'ck.new.methodBlocked': ['方法预检阻断：当前 spec-v1 规格不完整，enforce 模式下不能开启工作流目标；请先补齐规格，或切到 delivery（自举）模式。', 'Blocked by method preflight: the spec-v1 spec is incomplete and enforce mode cannot open a workflow goal; complete the spec or switch to delivery (bootstrap) mode.'],
  'ck.new.methodShadow': ['方法预检告警（shadow）：当前 spec-v1 规格不完整，仍可开启；建议先补齐缺口。', 'Method preflight warning (shadow): the spec-v1 spec is incomplete; you can still start, but consider closing the gaps.'],
  'ck.new.riskBlocked': ['高风险规格（H）：当前方法不允许高风险自主推进（allowHighRisk=false），请关闭「自主推进」后再启动。', 'High-risk spec (H): this method does not allow autonomous high-risk runs (allowHighRisk=false); turn off Autonomous run to start.'],
  'ck.kind.H': ['正常场景', 'Normal (happy path)'],
  'ck.kind.E': ['异常边界场景', 'Error / edge case'],
  'ck.kind.INV': ['不变式场景', 'Invariant'],
  'ck.autonomy.title': ['自主推进', 'Autonomous run'],
  'ck.autonomy.on': ['自主推进中', 'Autonomous run on'],
  'ck.autonomy.off': ['自主推进未开启', 'Autonomous run off'],
  'ck.autonomy.hintOn': ['自动处理契约确认、候选绑定和复核证据，按工作流约定交付。人工节点仍会暂停。', 'Confirms scope, binds candidates and records evidence up to the workflow endpoint. Manual steps still pause.'],
  'ck.autonomy.hintOff': ['人工节点与验收会停下等人；开启后按当前配置继续，预检不通过会拒绝。', 'Human nodes and acceptance wait for a person; enabling resumes under current config and is refused if preflight fails.'],
  'ck.autonomy.progress': ['{done}/{total} 个节点完成', '{done}/{total} nodes done'],
  'ck.autonomy.current': ['当前：{node}', 'Current: {node}'],
  'ck.autonomy.waiting': ['等待：{node}', 'Waiting: {node}'],
  'ck.autonomy.enable': ['开启自主推进', 'Enable autonomous run'],
  'ck.autonomy.disable': ['暂停自主推进', 'Pause autonomous run'],
  'ck.autonomy.ended': ['自主推进已结束', 'Autonomous run ended'],
  'ck.autonomy.paused': ['已暂停自主推进，现场保留。', 'Autonomous run paused; work is preserved.'],
  'ck.autonomy.resumed': ['已开启自主推进。', 'Autonomous run enabled.'],
  // M1 目标级验证台账（T02）：逐 AC 状态、候选版本确认与例外。旧目标只显示历史口径，不补造记录。
  'ck.wf.execution.delivery': ['MR {mr} · 流水线 {pipeline} · 部署作业 {job} · 提交 {commit}', 'MR {mr} · Pipeline {pipeline} · Deploy job {job} · Commit {commit}'],
  'ck.wf.execution.uat': ['UAT {status} · 验证记录 {records} · 失效记录 {invalidations} · 重试节点 {nodes}', 'UAT {status} · Verification records {records} · Invalidations {invalidations} · Retried nodes {nodes}'],
  'ck.wf.execution': ['执行总结 · 工单 {used}/{limit} · 轮次 {rounds}/{cap} · 阻塞 {blocked}', 'Execution summary · Tickets {used}/{limit} · Rounds {rounds}/{cap} · Blockers {blocked}'],
  'ck.wf.title': ['验证台账', 'Verification ledger'],
  // UC-CANDIDATE-INTEGRATION：整合候选（多子候选）在验证台账内独立展示，绑定摘要、状态、拒绝/失败原因与最小复验动作。
  'ck.integration.title': ['整合候选', 'Integration candidate'],
  'ck.integration.empty': ['暂无整合候选', 'No integration candidates'],
  'ck.integration.bound': ['子候选绑定 {count} 个 · 基线 {baseline}', '{count} bound children · baseline {baseline}'],
  'ck.integration.baseline': ['批准基线', 'Approved baseline'],
  'ck.integration.id': ['整合候选 ID', 'Integration candidate ID'],
  'ck.integration.digest': ['摘要', 'Digest'],
  'ck.integration.tree': ['整合树', 'Integration tree'],
  'ck.integration.current': ['当前', 'Current'],
  'ck.integration.history': ['历史（已被替代，仅可回查）', 'History (superseded, read-only)'],
  'ck.integration.status.pending': ['待独立复验', 'Awaiting independent verification'],
  'ck.integration.status.verifying': ['独立复验中', 'Verifying independently'],
  'ck.integration.status.passed': ['独立复验通过', 'Independent verification passed'],
  'ck.integration.status.failed': ['组合检查失败', 'Combination check failed'],
  'ck.integration.status.superseded': ['已被替代', 'Superseded'],
  'ck.integration.status.stale': ['已过期（基线已变）', 'Stale (baseline changed)'],
  'ck.integration.child': ['子候选 {id} · 提交 {commit} · 来源 {source}', 'Child {id} · commit {commit} · source {source}'],
  'ck.integration.children': ['子候选绑定与来源', 'Bound children and sources'],
  'ck.integration.verify.independent': ['本结果仅绑定整合候选自身独立复验，不沿用子候选复验。', 'This result belongs only to the integration candidate\'s own independent verification; child verifications are not reused.'],
  'ck.integration.verify.run': ['开始独立复验', 'Run independent verification'],
  'ck.integration.verify.retry': ['重新独立复验', 'Verify again independently'],
  'ck.integration.verify.busy': ['正在独立复验…', 'Verifying independently…'],
  'ck.integration.verify.blocked': ['当前整合候选已过期或处于历史，不能复验。', 'The current integration candidate is stale or historical and cannot be verified.'],
  'ck.integration.create.title': ['发起整合（选择 2 个及以上已独立复验的子候选）', 'Create integration (select 2 or more independently verified children)'],
  'ck.integration.create.run': ['生成整合候选', 'Create integration candidate'],
  'ck.integration.create.busy': ['正在生成整合候选…', 'Creating integration candidate…'],
  'ck.integration.create.needChildren': ['至少选择 2 个已独立复验通过且当前有效的子候选，才能发起整合。', 'Select at least 2 currently valid, independently verified children to create an integration candidate.'],
  'ck.integration.create.blocked': ['当前不可发起整合：请先确认目标契约、等待提交完成或刷新。', 'Integration is unavailable now: confirm the goal contract, wait for pending work to finish, or refresh.'],
  'ck.integration.create.empty': ['没有可用的子候选：每个子候选都需独立复验通过且覆盖当前契约全部 AC。', 'No eligible children: each child must pass its own independent verification covering every contract AC.'],
  'ck.integration.createdToast': ['已生成新的整合候选，请独立复验', 'New integration candidate created; run its independent verification'],
  'ck.integration.delivery.blocked': ['组合检查失败，已拒绝交付；失败证据已保留，修复后请生成新的整合候选重验。', 'The combination check failed, so delivery is blocked; failure evidence is kept. After fixing, create and verify a new integration candidate.'],
  'ck.integration.reject.title': ['整合被拒绝', 'Integration rejected'],
  'ck.integration.reject.item': ['{at} · {reason}', '{at} · {reason}'],
  'ck.integration.reject.conflict': ['冲突路径：{paths}', 'Conflicting paths: {paths}'],
  'ck.integration.reject.children': ['涉及子候选：{children}', 'Children involved: {children}'],
  'ck.integration.evidence': ['证据引用：{refs}', 'Evidence refs: {refs}'],
  'ck.integration.failedChecks': ['失败检查：{checks}', 'Failed checks: {checks}'],
  'ck.integration.failure.show': ['展开失败详情', 'Show failure details'],
  'ck.integration.failure.hide': ['收起失败详情', 'Hide failure details'],
  'ck.integration.verifiedToast': ['整合候选独立复验完成', 'Integration candidate independently verified'],
  'ck.stale.summary.title': ['版本变化：旧输入已失效', 'Version changed: old input invalidated'],
  'ck.stale.summary.fromTo': ['失效 {from} → 换版时 {to}', 'Stale {from} → replacement {to}'],
  'ck.stale.summary.affected': ['涉及 {count} 项任务或实例，仅供审计，无需逐项处理', 'History for {count} tasks or instances. No action needed on these records.'],
  'ck.stale.summary.reason': ['旧版批准、回应、验证与任务引用不参与当前判定，也不能授权新版本。', 'Old approvals, responses, verification and task references neither count for the current version nor authorize a new one.'],
  'ck.stale.summary.item': ['{kind} · {id} · 原因 {reason}', '{kind} · {id} · reason {reason}'],
  'ck.stale.summary.status': ['已失效（仅可审计）', 'Invalidated (audit only)'],
  'ck.stale.archive.title': ['迟到归档（已归档，未生效）', 'Late records (archived, not applied)'],
  'ck.stale.archive.empty': ['暂无迟到记录', 'No late records'],
  'ck.stale.archive.show': ['展开迟到归档（{count}）', 'Show late archive ({count})'],
  'ck.stale.archive.hide': ['收起迟到归档', 'Hide late archive'],
  'ck.stale.archive.target': ['目标', 'Target'],
  'ck.stale.archive.version': ['原版本', 'Old version'],
  'ck.stale.archive.kind': ['类型', 'Kind'],
  'ck.stale.archive.arrivedAt': ['到达时间', 'Arrived at'],
  'ck.stale.archive.source': ['来源', 'Source'],
  'ck.stale.archive.reason': ['拒绝原因', 'Rejection reason'],
  'ck.stale.archive.approval': ['批准', 'Approval'],
  'ck.stale.archive.response': ['回应', 'Response'],
  'ck.stale.archive.verification': ['验证', 'Verification'],
  'ck.stale.archive.planDecision': ['计划决定', 'Plan decision'],
  'ck.stale.archive.message': ['消息', 'Message'],
  'ck.stale.archive.externalDecision': ['外部决定', 'External decision'],
  'ck.stale.archive.note': ['已归档（未生效）：到达于 {at}，原因：{reason}', 'Archived (not applied): arrived {at}, reason: {reason}'],
  'ck.stale.conflict.title': ['版本已变化，本次提交未生效（409）', 'Version changed; this submission was not applied (409)'],
  'ck.stale.conflict.keep': ['已保留你填写的依据草稿，旧版本的确认状态已清除。请刷新核对当前版本后手动重试。', 'Your draft input is kept and the old-version selection was cleared. Review the current version and retry manually.'],
  'ck.stale.conflict.retry': ['采用当前版本后重试', 'Use current version and retry'],
  'ck.wf.reviewRun': ['查看验证运行', 'Open verification run'],
  'ck.wf.pending': ['正在读取验证台账…', 'Reading the verification ledger…'],
  'ck.wf.unavailable': ['验证台账暂不可用。恢复台账原件后刷新核对；当前不能确认候选或签收报告。', 'The verification ledger is unavailable. Restore the original ledger and refresh to review it before confirming a candidate or signing the report.'],
  'ck.progress.unavailable': ['台账待恢复，验收进度暂不可核对。', 'Restore the ledger before reviewing acceptance progress.'],
  'ck.wf.legacy': ['这是旧口径目标：只按工单验收记录，不生成逐 AC 实测记录。', 'This goal predates per-AC verification: only the Ticket acceptance is recorded; no per-AC evidence is invented.'],
  'ck.wf.noTarget': ['尚未绑定候选版本', 'No candidate bound'],
  'ck.wf.target': ['{target} · 修订 {revision}', '{target} · r{revision}'],
  'ck.wf.confirmed': ['已确认 {target}（{env}）· {at}', 'Confirmed {target} ({env}) · {at}'],
  'ck.wf.never': ['未确认', 'Not confirmed'],
  'ck.wf.drift': ['规格已变，待确认', 'Spec changed — confirm again'],
  'ck.wf.confirm': ['确认候选版本', 'Confirm candidate'],
  'ck.wf.exception': ['接受例外', 'Accept risk'],
  'ck.wf.accept': ['签收验证报告', 'Accept verification report'],
  'ck.wf.acceptHint': ['核对当前候选与逐项证据后签收。签收完成本次验证报告，不代表已合并或已部署。', 'Review the candidate and per-AC evidence. This accepts the verification report; it does not declare a merge or deployment.'],
  'ck.wf.acceptNote': ['实际核对与签收说明', 'Review and acceptance notes'],
  'ck.wf.acceptedToast': ['已签收当前验证报告', 'Verification report accepted'],
  'ck.wf.endpoint.reportdelivered': ['验证报告已签收', 'Verification report accepted'],
  'ck.wf.signature.unavailable': ['签收原件待核对', 'Acceptance receipt needs review'],
  'ck.wf.signature.recover': ['恢复签收原件后重新核对。', 'Restore the original acceptance receipt and review it again.'],
  'ck.wf.finding.reobserve': ['先在当前候选重新观察，再记录处理结论。', 'Observe this finding on the current candidate before recording a resolution.'],
  'ck.wf.finding.receiptMissing': ['原处理依据待核对；可恢复原件，或重新审阅后记录新的处理结论。', 'Restore the original decision, or review this observation again and record a new resolution.'],
  'ck.wf.exceptedTag': ['例外', 'Excepted'],
  'ck.wf.confirmTitle': ['确认候选版本', 'Confirm candidate'],
  'ck.wf.confirmHint': ['填这次要验的提交或部署。确认后，绑定别的版本的记录会被标为过期，需要重验。', 'Name the commit or deploy under test. Records bound to another version become stale and must be re-verified.'],
  'ck.wf.exceptionTitle': ['接受例外', 'Accept an exception'],
  'ck.wf.exceptionHint': ['这个 AC 仍然算失败；例外只记下谁在什么理由下接受了风险。不可豁免的硬规则不能在这里放行。', 'The AC stays failed; the exception only records who accepted the risk and why. Non-waivable hard rules cannot be waived here.'],
  'ck.wf.targetLabel': ['候选版本（提交或部署）', 'Candidate (commit or deploy)'],
  'ck.wf.reasonLabel': ['接受风险的理由', 'Why the risk is accepted'],
  'ck.wf.submit': ['确认', 'Confirm'],
  'ck.wf.cancel': ['取消', 'Cancel'],
  'ck.wf.confirmedToast': ['已确认候选版本 {target}', 'Candidate {target} confirmed'],
  'ck.wf.exceptedToast': ['已记录 {ac} 的例外', 'Exception recorded for {ac}'],
  'ck.wf.outcome.passed': ['全部通过', 'All passed'],
  'ck.wf.outcome.failed': ['未通过', 'Failed'],
  'ck.wf.outcome.acceptedwithexceptions': ['带例外验收', 'Accepted with exceptions'],
  'ck.wf.outcome.incomplete': ['未完成', 'Incomplete'],
  'ck.wf.outcome.conflict': ['结果冲突', 'Conflicting results'],
  'ck.wf.outcome.blocked': ['被阻塞', 'Blocked'],
  // P1-3：工作流实际到达的终点，不能与 AC 判定混为一谈（PR 可审阅 ≠ 已合并 ≠ 已部署）。
  'ck.wf.endpoint.label': ['终点：{endpoint}', 'Endpoint: {endpoint}'],
  'ck.wf.endpoint.prready': ['PR 可审阅', 'PR ready'],
  'ck.wf.endpoint.merged': ['已合并', 'Merged'],
  'ck.wf.endpoint.deployed': ['已部署', 'Deployed'],
  'ck.wf.endpoint.completed': ['验收完成', 'Accepted'],
  'ck.wf.state.passed': ['通过', 'Passed'],
  'ck.wf.state.failed': ['失败', 'Failed'],
  'ck.wf.state.blocked': ['阻塞', 'Blocked'],
  'ck.wf.state.notrun': ['未运行', 'Not run'],
  'ck.wf.state.conflict': ['冲突', 'Conflict'],
  'ck.wf.state.unverified': ['未验证', 'Unverified'],
  'ck.wf.state.pending': ['待派', 'Pending'],
  'ck.wf.state.ready': ['待派', 'Ready'],
  'ck.wf.state.dispatching': ['派单中', 'Dispatching'],
  'ck.wf.state.running': ['进行中', 'Running'],
  'ck.wf.state.evaluating': ['评估中', 'Evaluating'],
  'ck.wf.state.succeeded': ['已完成', 'Succeeded'],
  'ck.wf.state.waitinghuman': ['等人工决定', 'Waiting for a person'],
  'ck.wf.state.waitingexternal': ['等外部状态', 'Waiting on an external state'],
  'ck.wf.state.stale': ['过期', 'Stale'],
  'ck.wf.state.stopped': ['已停止', 'Stopped'],
  'ck.wf.state.other': ['未知状态', 'Unknown state'],
  'ck.wf.validity.stale': ['记录已过期', 'Record is stale'],
  'ck.wf.validity.unbound': ['未绑定版本', 'Not bound to a version'],
  'ck.wf.validity.missingevidence': ['缺证据引用', 'Missing evidence'],
  // T04：节点台账与预算——驾驶舱要看到每个节点做到哪、为什么等、谁在做、还剩多少额度。
  'ck.wf.nodes': ['节点', 'Nodes'],
  'ck.wf.partialUsage': [' · 部分运行未上报用量', ' · Some runs did not report usage'],
  'ck.wf.ticketBreakdown': ['主流程含专项 {workflow} · 局部协同 {localTeam}', 'Workflow including specialist {workflow} · Local team {localTeam}'],
  'ck.wf.budget': ['预算：派单 {tickets}{ticketsLimit} · 智能体运行 {runs}{runsLimit}', 'Budget: dispatches {tickets}{ticketsLimit} · agent runs {runs}{runsLimit}'],
  'ck.wf.noBudget': ['未设上限', 'No cap'],
  'ck.wf.node.bot': ['{bot}{source}', '{bot}{source}'],
  'ck.wf.node.source.node': ['（节点指定）', ' (node)'],
  'ck.wf.node.source.stage': ['（阶段分配）', ' (stage)'],
  'ck.wf.node.source.default': ['（默认）', ' (default)'],
  'ck.wf.node.source.pick': ['（人工选择）', ' (picked)'],
  'ck.wf.node.source.explicit-repo': ['（仓库指定）', ' (repo)'],
  'ck.wf.node.source.explicit-ticket': ['（工单指定）', ' (ticket)'],
  'ck.wf.node.source.explicit-text': ['（文本指定）', ' (text)'],
  'ck.wf.node.source.inherit': ['（继承）', ' (inherited)'],
  'ck.wf.node.source.other': ['（其他来源）', ' (other source)'],
  'ck.wf.node.retry': ['重试节点', 'Retry node'],
  'ck.wf.node.retriedToast': ['已把 {id} 放回待派', 'Node {id} is pending again'],
  'ck.wf.node.adjustRounds': ['调高轮次上限', 'Raise authorized rounds'],
  'ck.wf.node.openLedger': ['去验证台账确认 AC', 'Open the ledger to confirm ACs'],
  'ck.wf.ac.confirmPass': ['确认通过', 'Confirm pass'],
  'ck.wf.ac.confirmTitle': ['确认 AC 通过', 'Confirm AC as passed'],
  'ck.wf.ac.confirmHint': ['只确认这一条待收口 AC 通过；依据会作为人工验证记录写入台账。', 'Confirms this pending AC as passed; the note becomes a human verification record in the ledger.'],
  'ck.wf.ac.confirmedToast': ['已确认 AC {ac} 通过', 'AC {ac} confirmed as passed'],
  'ck.wf.range': ['契约范围', 'Contract scope'],
  'ck.wf.range.confirmed': ['已确认 · 修订 {revision} · {env} · {at}', 'Confirmed · r{revision} · {env} · {at}'],
  'ck.wf.range.never': ['契约范围尚未确认', 'Contract scope not confirmed'],
  'ck.wf.candidate': ['候选版本', 'Candidate'],
  'ck.wf.frozenCandidate': ['冻结候选 {id} · {sha}', 'Frozen candidate {id} · {sha}'],
  'ck.wf.frozenCandidateFrom': ['来自工单 {ticket}', 'from ticket {ticket}'],
  'ck.wf.confirmFrozenHint': ['已预填最近冻结候选的完整提交；直接确认即可，也可改成其它提交或部署标识。',
    'Prefilled with the full commit of the latest frozen candidate; confirm as is, or replace it with another commit or deploy id.'],
  'ck.wf.confirmScopeHint': ['只绑定本次被测版本，不代表验收通过；确认后绑定旧版本的证据会标为过期。',
    'Binds the version under test only — it does not mean acceptance; evidence bound to an older version becomes stale.'],
  'ck.wf.confirmScope': ['确认契约范围', 'Confirm contract scope'],
  'ck.wf.confirmScopeTitle': ['确认契约范围', 'Confirm contract scope'],
  'ck.wf.scopeConfirmedToast': ['已确认契约范围', 'Contract scope confirmed'],
  'ck.wf.bindFrozen': ['绑定冻结候选', 'Bind frozen candidate'],
  'ck.wf.bindTitle': ['绑定冻结候选', 'Bind frozen candidate'],
  'ck.wf.bindHint': ['把最近冻结候选的完整提交绑定到当前契约；绑定完成后才能进入独立复核与验证。',
    'Bind the full commit of the latest frozen candidate to this contract; review and validation unlock after binding.'],
  'ck.wf.boundToast': ['已绑定冻结候选 {target}', 'Frozen candidate {target} bound'],
  'ck.wf.importValidation': ['导入验证证据', 'Import verification evidence'],
  'ck.wf.importTitle': ['导入验证证据', 'Import verification evidence'],
  'ck.wf.importHint': ['提交 JSON 数组，每项包含 acId、result、target、contractRevision、specDigest、acDigest、observed 与证据引用；服务端会校验完整性与版本绑定。',
    'Submit a JSON array; each item needs acId, result, target, contractRevision, specDigest, acDigest, observed and evidence refs. The server verifies integrity and version binding.'],
  'ck.wf.importInputLabel': ['验证证据 JSON', 'Verification evidence JSON'],
  'ck.wf.importInvalidJson': ['请输入合法的 JSON 数组', 'Enter a valid JSON array'],
  'ck.wf.importedToast': ['已导入 {count} 条验证证据', 'Imported {count} verification records'],
  'ck.wf.nodes.col.stage': ['阶段', 'Stage'],
  'ck.wf.nodes.col.role': ['角色与类型', 'Role & kind'],
  'ck.wf.nodes.col.summary': ['摘要', 'Summary'],
  'ck.wf.nodes.col.state': ['状态', 'State'],
  'ck.wf.nodes.col.source': ['执行者来源', 'Executor source'],
  'ck.wf.nodes.col.actions': ['操作', 'Actions'],
  'ck.wf.node.expand': ['展开摘要', 'Show summary'],
  'ck.wf.node.collapse': ['收起摘要', 'Hide summary'],
  'ck.wf.overview.progress': ['进度 {done}/{total}', '{done}/{total} done'],
  'ck.wf.overview.current': ['当前：{stage} · {node}（{state}）', 'Now: {stage} · {node} ({state})'],
  'ck.wf.overview.action': ['需要你：{action}', 'Needs you: {action}'],
  'ck.wf.overview.idle': ['当前没有进行中的节点', 'No node is running right now'],
  'ck.wf.stage.requirements': ['需求', 'Requirements'],
  'ck.wf.stage.draft-requirements': ['需求草案', 'Requirements draft'],
  'ck.wf.stage.design': ['设计', 'Design'],
  'ck.wf.stage.design-solution': ['方案设计', 'Solution design'],
  'ck.wf.stage.development': ['开发', 'Development'],
  'ck.wf.stage.implement': ['实现', 'Implement'],
  'ck.wf.stage.verify': ['验证', 'Verify'],
  'ck.wf.stage.verification': ['验证', 'Verification'],
  'ck.wf.stage.review': ['评审', 'Review'],
  'ck.wf.stage.acceptance': ['验收', 'Acceptance'],
  'ck.wf.stage.accept': ['验收', 'Accept'],
  'ck.wf.stage.testing': ['测试', 'Testing'],
  'ck.wf.stage.delivery': ['交付', 'Delivery'],
  'ck.wf.stage.other': ['阶段（{stage}）', 'Stage ({stage})'],
  'ck.wf.role.plan': ['规划', 'Plan'],
  'ck.wf.role.design': ['设计', 'Design'],
  'ck.wf.role.implement': ['实现', 'Implement'],
  'ck.wf.role.develop': ['开发', 'Develop'],
  'ck.wf.role.review': ['评审', 'Review'],
  'ck.wf.role.verify': ['验证', 'Verify'],
  'ck.wf.role.accept': ['验收', 'Accept'],
  'ck.wf.role.human': ['人工处理', 'Human'],
  'ck.wf.role.agent': ['智能体', 'Agent'],
  'ck.wf.role.triage': ['分诊', 'Triage'],
  'ck.wf.role.fix': ['修复', 'Fix'],
  'ck.wf.role.bot': ['实例执行', 'Agent'],
  'ck.wf.role.draft-requirements': ['需求草案', 'Requirements draft'],
  'ck.wf.role.design-solution': ['方案设计', 'Solution design'],
  'ck.wf.role.confirm-contract': ['确认契约', 'Confirm contract'],
  'ck.wf.role.confirm-target': ['确认候选', 'Confirm candidate'],
  'ck.wf.role.review-code': ['代码评审', 'Code review'],
  'ck.wf.role.gates': ['闸门检查', 'Gates'],
  'ck.wf.role.full-verify': ['完整验证', 'Full verification'],
  'ck.wf.role.validate-acs': ['逐 AC 验证', 'Validate ACs'],
  'ck.wf.role.re-verify': ['复验', 'Re-verify'],
  'ck.wf.role.investigate': ['调查', 'Investigate'],
  'ck.wf.role.merge-findings': ['收敛发现', 'Merge findings'],
  'ck.wf.role.test': ['测试', 'Test'],
  'ck.wf.role.await-deploy': ['等待部署', 'Await deploy'],
  'ck.wf.role.deliver': ['交付', 'Deliver'],
  'ck.wf.role.pr-ready': ['PR 就绪', 'PR ready'],
  'ck.wf.role.final-check': ['最终核对', 'Final check'],
  'ck.wf.role.other': ['执行节点（{role}）', 'Node ({role})'],
  'ck.wf.kind.human': ['人工', 'Human'],
  'ck.wf.kind.agent': ['智能体', 'Agent'],
  'ck.wf.kind.bot': ['执行实例', 'Agent'],
  'ck.wf.kind.other': ['类型：{kind}', 'Kind: {kind}'],
  'ck.wf.node.raw': ['查看原始报告', 'View raw report'],
  'ck.wf.overview.blocked': ['被阻塞：', 'Blocked: '],
  'ck.wf.acs': ['逐 AC 验证台账', 'Per-AC verification ledger'],
  'ck.wf.acs.col.id': ['编号', 'ID'],
  'ck.wf.acs.col.title': ['标题', 'Title'],
  'ck.wf.acs.col.evidence': ['证据', 'Evidence'],
  'ck.wf.acs.col.state': ['状态', 'State'],
  'ck.wf.acs.col.notes': ['备注与人工请求', 'Notes & human requests'],
  'ck.wf.acs.col.actions': ['操作', 'Actions'],
  'ck.wf.validity.other': ['记录状态待核对', 'Record needs review'],
  'ck.wf.finding.category.other': ['其他发现', 'Other finding'],
  'ck.wf.finding.state.other': ['待处理', 'Open'],
  // T07：收敛发现——稳定 id、类别与状态；非代码故障由人处理并留结论，代码缺陷只走修复与复验。
  'ck.wf.findings': ['收敛发现', 'Findings'],
  'ck.wf.findings.counts': ['未修复 {open} · 已验证 {verified}/{total}', 'Open {open} · Verified {verified}/{total}'],
  'ck.wf.finding.category.codedefect': ['代码缺陷', 'Code defect'],
  'ck.wf.finding.category.businessambiguity': ['业务歧义', 'Business ambiguity'],
  'ck.wf.finding.category.environment': ['环境故障', 'Environment'],
  'ck.wf.finding.state.open': ['未修复', 'Open'],
  'ck.wf.finding.state.fixed': ['已修复待复验', 'Fixed, awaiting re-verification'],
  'ck.wf.finding.state.verified': ['已验证', 'Verified'],
  'ck.wf.finding.resolve': ['已处理', 'Resolved'],
  'ck.wf.finding.title': ['记录 finding 处理结论', 'Resolve finding'],
  'ck.wf.finding.hint': ['写明处理结论、依据与已验证范围；代码缺陷不能在这里关闭。',
    'Record what was done, on what evidence and what was re-checked. Code defects cannot be closed here.'],
  'ck.wf.finding.resolvedToast': ['已记录 {id} 的处理结论', 'Recorded the resolution of {id}'],
  // G-000011：未上报用量豁免——只解除单条预留的保守冻结，保留未上报事实与原始用量，不伪造 0 用量。
  'ck.wf.reconcile.noNode': ['未关联节点', 'No node'],
  // P0：未知程序槽位人工核对——外部程序动作结果未知时保留并发占用并阻止自动重放；核对后按结论结算槽位并放回节点。
  'ck.wf.reconcile.title': ['待核对的程序活动槽位', 'Program activity slots awaiting reconciliation'],
  'ck.wf.reconcile.hint': ['上一轮外部程序活动（交付、PR 终点、等部署、全检）的结果未知，槽位继续占用并发池并阻止自动重放。核对实际结果后选定结论并写明依据。',
    'A previous external program activity (delivery, PR endpoint, awaiting deployment, final check) has an unknown outcome; its slot keeps occupying the pool and blocks automatic replay. Check what actually happened, then pick an outcome and record why.'],
  'ck.wf.reconcile.unknown': ['未知占用', 'Unknown occupant'],
  'ck.wf.reconcile.open': ['核对程序槽位', 'Reconcile slot'],
  'ck.wf.reconcile.openLabel': ['核对程序槽位 {id}', 'Reconcile program slot {id}'],
  'ck.wf.reconcile.dialogTitle': ['核对未知的程序活动槽位', 'Reconcile unknown program activity slot'],
  'ck.wf.reconcile.confirmHint': ['核对只结算这条程序槽位：不会补写外部动作，也不会伪造结果；节点放回后由下一轮按工单与台账事实重新判定。',
    'Reconciliation only settles this program slot: it does not replay or invent the external action. The node returns to the queue and re-derives its verdict from the recorded facts on the next pass.'],
  'ck.wf.reconcile.version': ['目标修订与候选', 'Target revision & candidate'],
  'ck.wf.reconcile.selected': ['所选槽位', 'Selected slot'],
  'ck.wf.reconcile.node': ['节点或阶段', 'Node or stage'],
  'ck.wf.reconcile.outcomeLabel': ['核对结论（必选）', 'Outcome (required)'],
  'ck.wf.reconcile.outcome.releasedOption': ['确认未实际执行，释放后安全重试（released）', 'Confirmed not executed; release and safely retry (released)'],
  'ck.wf.reconcile.outcome.consumedOption': ['确认已实际执行，按现状重新判定（consumed）', 'Confirmed executed; re-derive from recorded facts (consumed)'],
  'ck.wf.reconcile.outcome.released': ['确认未发生（released）', 'Confirmed not started (released)'],
  'ck.wf.reconcile.outcome.consumed': ['确认已发生（consumed）', 'Confirmed it happened (consumed)'],
  'ck.wf.reconcile.outcomeHint': ['选「未实际执行」可安全重试；选「已实际执行」会只记录结论并按现有台账重新判断，不会重复宣称成功。',
    'Choose "not executed" to safely retry; choose "executed" to record the fact and re-check the ledger without claiming success.'],
  'ck.wf.reconcile.reasonLabel': ['核对依据（必填）', 'Reason for reconciliation (required)'],
  'ck.wf.reconcile.reasonPlaceholder': ['例如：已核对 PR 已创建并指向该候选，/或确认推送前进程已退出',
    'e.g. verified the PR exists for this candidate, or confirmed the process exited before pushing'],
  'ck.wf.reconcile.reasonHint': ['必填，最多 500 字；写明核对依据，回执会保存这段原因。',
    'Required, up to 500 characters. Explain what you verified; the reason is kept with the receipt.'],
  'ck.wf.reconcile.tooLong': ['依据最多 500 字。', 'Reason must be 500 characters or fewer.'],
  'ck.wf.reconcile.confirm': ['确认核对', 'Confirm reconciliation'],
  'ck.wf.reconcile.cancel': ['取消', 'Cancel'],
  'ck.wf.reconcile.close': ['关闭', 'Close'],
  'ck.wf.reconcile.submitting': ['正在提交…', 'Submitting…'],
  'ck.wf.reconcile.receiptTitle': ['核对已记录', 'Reconciliation recorded'],
  'ck.wf.reconcile.receiptHint': ['槽位已按核对结论结算；停在 program-reconcile 的节点已放回队列。',
    'The slot is settled by the recorded outcome; a node parked on program-reconcile returned to the queue.'],
  'ck.wf.reconcile.receiptRecord': ['决定记录', 'Decision record'],
  'ck.wf.reconcile.receiptSlot': ['程序槽位', 'Program slot'],
  'ck.wf.reconcile.receiptOutcome': ['核对结论', 'Outcome'],
  'ck.wf.reconcile.receiptAt': ['记录时间', 'Recorded at'],
  'ck.wf.reconcile.replayed': ['幂等重放：本次请求与已记录的决定相同。', 'Idempotent replay: this request matches the recorded decision.'],
  // UC-RUN-RECONCILE：未知 worker 运行预留（退出未确认）人工核对——只结算预留，不伪造用量或成功，节点下一拍按事实重判。
  'ck.wf.runReconcile.title': ['待核对的未知运行预留', 'Unknown run reservations awaiting reconciliation'],
  'ck.wf.runReconcile.hint': ['工作流尝试的 worker 运行退出未确认，预留保持未知并继续占用名额与 token。核对实际结果后选定结论并写明依据；核对不伪造用量或成功，节点下一拍按事实重判。',
    'A workflow attempt\'s worker run exited unconfirmed, so its reservation stays unknown and keeps occupying its run slot and tokens. Check what actually happened, then pick an outcome and record why; reconciliation never invents usage or success, and the node re-reads facts on the next tick.'],
  'ck.wf.runReconcile.unknown': ['结果未知', 'Outcome unknown'],
  'ck.wf.runReconcile.open': ['核对运行槽位', 'Reconcile run slot'],
  'ck.wf.runReconcile.openLabel': ['核对运行槽位 {id}', 'Reconcile run slot {id}'],
  'ck.wf.runReconcile.dialogTitle': ['核对未知的运行槽位', 'Reconcile unknown run slot'],
  'ck.wf.runReconcile.confirmHint': ['核对只结算这条运行预留：不会补写运行结果、伪造用量或推进后继；结论与依据会写入不可变决定记录。',
    'Reconciliation only settles this run reservation: it does not invent a run result or usage, and does not advance successors. The outcome and reason are recorded as an immutable decision.'],
  'ck.wf.runReconcile.version': ['目标修订与候选', 'Target revision & candidate'],
  'ck.wf.runReconcile.selected': ['所选槽位', 'Selected slot'],
  'ck.wf.runReconcile.node': ['节点或阶段', 'Node or stage'],
  'ck.wf.runReconcile.ticket': ['工单：{id}', 'Ticket: {id}'],
  'ck.wf.runReconcile.run': ['运行：{id}', 'Run: {id}'],
  'ck.wf.runReconcile.snapshot': ['预留快照', 'Reservation snapshot'],
  'ck.wf.runReconcile.snapshotSummary': ['快照：状态 {state} · {tokens} tokens · 用量：{usage}',
    'Snapshot: state {state} · {tokens} tokens · usage: {usage}'],
  'ck.wf.runReconcile.usageReported': ['已上报', 'reported'],
  'ck.wf.runReconcile.usageUnknown': ['未知', 'unknown'],
  'ck.wf.runReconcile.reasonLabelWait': ['等待原因', 'Waiting reason'],
  'ck.wf.runReconcile.outcomeLabel': ['核对结论（必选）', 'Outcome (required)'],
  'ck.wf.runReconcile.outcome.releasedOption': ['released：确认运行未发生/未启动，归还运行名额与占用',
    'released: confirmed the run never started; return the run slot and occupancy'],
  'ck.wf.runReconcile.outcome.consumedOption': ['consumed：确认运行已发生/已退出，保持并结算既有用量，缺失仍记未知，不自动重放',
    'consumed: confirmed the run started or exited; keep and settle recorded usage, keep missing usage unknown, and do not replay automatically'],
  'ck.wf.runReconcile.outcome.released': ['确认未发生（released）', 'Confirmed not started (released)'],
  'ck.wf.runReconcile.outcome.consumed': ['确认已发生（consumed）', 'Confirmed it happened (consumed)'],
  'ck.wf.runReconcile.outcomeHint': ['released 确认运行未发生/未启动：归还运行名额与占用，节点回到待派由下一拍按事实重判；consumed 确认运行已发生/已退出：保持并结算既有用量，缺失用量仍记未知，不自动重放。',
    'released confirms the run never started: it returns the run slot and occupancy and the node returns to pending for the next tick to re-read facts. consumed confirms the run started or exited: existing usage stays settled, missing usage stays unknown, and the run is not replayed automatically.'],
  'ck.wf.runReconcile.noteLabel': ['核对依据（必填）', 'Reason for reconciliation (required)'],
  'ck.wf.runReconcile.notePlaceholder': ['例如：已核对原运行日志与进程状态，确认运行在启动前退出',
    'For example: checked the run log and process state and confirmed the run exited before starting'],
  'ck.wf.runReconcile.noteHint': ['必填，最多 500 字；写明核对依据，回执会保存这段原因。',
    'Required, at most 500 characters; explain the basis for the decision and the receipt keeps this reason.'],
  'ck.wf.runReconcile.tooLong': ['依据最多 500 字。', 'Reason must be 500 characters or fewer.'],
  'ck.wf.runReconcile.confirm': ['确认核对', 'Confirm reconciliation'],
  'ck.wf.runReconcile.cancel': ['取消', 'Cancel'],
  'ck.wf.runReconcile.close': ['关闭', 'Close'],
  'ck.wf.runReconcile.submitting': ['正在提交…', 'Submitting…'],
  'ck.wf.runReconcile.receiptTitle': ['核对已记录', 'Reconciliation recorded'],
  'ck.wf.runReconcile.receiptHint': ['运行预留已按核对结论结算；节点下一拍按事实重判，核对本身不判成功、不推进后继。',
    'The run reservation is settled by the recorded outcome; the node re-reads facts on the next tick, and reconciliation itself neither marks success nor advances successors.'],
  'ck.wf.runReconcile.receiptRecord': ['决定记录', 'Decision record'],
  'ck.wf.runReconcile.receiptSlot': ['运行槽位', 'Run slot'],
  'ck.wf.runReconcile.receiptOutcome': ['核对结论', 'Outcome'],
  'ck.wf.runReconcile.receiptAt': ['记录时间', 'Recorded at'],
  'ck.wf.runReconcile.replayed': ['幂等重放：本次请求与已记录的决定相同。', 'Idempotent replay: this request matches the recorded decision.'],
  // UC-WRITE-SERIALIZATION：现场归属、等待队列与未知占用（只读投影；不提供覆盖或删除现场入口）。
  'ck.wf.sites.title': ['现场归属', 'Site ownership'],
  'ck.wf.sites.hint': ['只读任务各用独立只读现场，可并行；可写现场同一时点只允许一个写归属，冲突任务按现场顺序排队，释放后自动继续。',
    'Read-only tasks each use a dedicated read-only site and can run in parallel; a writable site allows only one write owner at a time, conflicting tasks wait in site order and continue automatically after release.'],
  'ck.wf.sites.empty': ['暂无现场占用', 'No site occupancy'],
  'ck.wf.sites.unavailable': ['现场归属暂不可用，暂不显示占用；可刷新后重试。',
    'Site ownership is temporarily unavailable; occupancy is not shown. Refresh to try again.'],
  'ck.wf.sites.refresh': ['刷新', 'Refresh'],
  'ck.wf.sites.col.path': ['现场路径', 'Site path'],
  'ck.wf.sites.col.mode': ['模式', 'Mode'],
  'ck.wf.sites.col.state': ['状态', 'State'],
  'ck.wf.sites.col.ticket': ['归属工单', 'Ticket'],
  'ck.wf.sites.col.instance': ['实例', 'Instance'],
  'ck.wf.sites.col.branch': ['分支', 'Branch'],
  'ck.wf.sites.col.base': ['基线', 'Base commit'],
  'ck.wf.sites.col.queue': ['等待队列', 'Waiting queue'],
  'ck.wf.sites.mode.write': ['可写现场 · 互斥', 'Writable · exclusive'],
  'ck.wf.sites.mode.readonly': ['只读现场 · 可并行', 'Read-only · parallel'],
  'ck.wf.sites.state.active': ['占用中', 'Occupied'],
  'ck.wf.sites.state.unknown': ['占用未知待核对', 'Unknown occupancy — reconcile'],
  'ck.wf.sites.state.idle': ['空闲', 'Idle'],
  'ck.wf.sites.retained': ['现场保留，等待核对；不会自动覆盖或删除。',
    'Site retained pending reconciliation; it is never overwritten or deleted automatically.'],
  'ck.wf.sites.unknownReason': ['原因：{reason}', 'Reason: {reason}'],
  'ck.wf.sites.noReason': ['持有者状态无法确认', 'Owner state could not be confirmed'],
  'ck.wf.sites.queueEmpty': ['无等待任务', 'No waiting tasks'],
  'ck.wf.sites.queuePosition': ['第 {position} 位 · 工单 {ticket} · 实例 {instance}', '#{position} · ticket {ticket} · instance {instance}'],
  'ck.wf.sites.queueResume': ['前序释放后自动继续', 'Continues automatically after the owner releases'],
  'ck.wf.sites.reconcile.open': ['核对现场占用', 'Reconcile site occupancy'],
  'ck.wf.sites.reconcile.openLabel': ['核对现场占用 {id}', 'Reconcile site occupancy {id}'],
  'ck.wf.sites.reconcile.dialogTitle': ['核对未知现场占用', 'Reconcile unknown site occupancy'],
  'ck.wf.sites.reconcile.confirmHint': ['核对只结算这条未知归属并保留现场与审计记录，不会覆盖或删除现场，也不会伪造任务结果；结论与依据写入不可变决定记录。',
    'Reconciliation only settles this unknown claim and keeps the site and audit trail; it never overwrites or deletes the site or invents task results. The outcome and reason are recorded as an immutable decision.'],
  'ck.wf.sites.reconcile.selected': ['所属现场', 'Site'],
  'ck.wf.sites.reconcile.claim': ['归属标识', 'Claim'],
  'ck.wf.sites.reconcile.ticket': ['工单与实例', 'Ticket & instance'],
  'ck.wf.sites.reconcile.branchBase': ['分支与基线', 'Branch & base'],
  'ck.wf.sites.reconcile.reason': ['未知占用原因', 'Unknown occupancy reason'],
  'ck.wf.sites.reconcile.outcomeLabel': ['核对结论（必选）', 'Outcome (required)'],
  'ck.wf.sites.reconcile.outcome.releasedOption': ['确认未启动或可回收，释放占用并推进队首（released）',
    'Confirmed not started or reclaimable; release the claim and advance queue (released)'],
  'ck.wf.sites.reconcile.outcome.consumedOption': ['确认已结束，结算占用并推进队首（consumed）',
    'Confirmed finished; settle the claim and advance queue without replay (consumed)'],
  'ck.wf.sites.reconcile.outcome.released': ['确认未启动/可回收（released）', 'Confirmed not started/reclaimable (released)'],
  'ck.wf.sites.reconcile.outcome.consumed': ['确认已结束（consumed）', 'Confirmed finished (consumed)'],
  'ck.wf.sites.reconcile.outcomeHint': ['两种结论都会保留现场与审计记录，仅释放当前归属并让等待队列按序继续。',
    'Both outcomes keep the workspace and audit trail, releasing only the current lock so queued work continues.'],
  'ck.wf.sites.reconcile.noteLabel': ['核对依据（必填）', 'Reason for reconciliation (required)'],
  'ck.wf.sites.reconcile.notePlaceholder': ['例如：已核对持有实例日志与进程，确认写任务已退出且现场保留',
    'For example: checked the owner instance logs and process and confirmed the writer exited while the site was retained'],
  'ck.wf.sites.reconcile.noteHint': ['必填，最多 500 字；写明核对依据，回执会保存这段原因。',
    'Required, at most 500 characters; explain the basis for the decision and the receipt keeps this reason.'],
  'ck.wf.sites.reconcile.tooLong': ['依据最多 500 字。', 'Reason must be 500 characters or fewer.'],
  'ck.wf.sites.reconcile.confirm': ['确认核对', 'Confirm reconciliation'],
  'ck.wf.sites.reconcile.cancel': ['取消', 'Cancel'],
  'ck.wf.sites.reconcile.close': ['关闭', 'Close'],
  'ck.wf.sites.reconcile.submitting': ['正在提交…', 'Submitting…'],
  'ck.wf.sites.reconcile.receiptTitle': ['核对已记录', 'Reconciliation recorded'],
  'ck.wf.sites.reconcile.receiptHint': ['现场占用已按核对结论结算；现场与决定记录保留，等待队列由 Host 按序推进。',
    'Site occupancy is settled by the recorded outcome; the site and decision record are kept, and the Host advances the waiting queue in order.'],
  'ck.wf.sites.reconcile.receiptRecord': ['决定记录', 'Decision record'],
  'ck.wf.sites.reconcile.receiptClaim': ['归属标识', 'Claim'],
  'ck.wf.sites.reconcile.receiptOutcome': ['核对结论', 'Outcome'],
  'ck.wf.sites.reconcile.receiptAt': ['记录时间', 'Recorded at'],
  'ck.wf.sites.reconcile.replayed': ['幂等重放：本次请求与已记录的决定相同。', 'Idempotent replay: this request matches the recorded decision.'],
})

const PHASES = ['bootstrap', 'testing', 'triage', 'fixing', 'waiting-deploy', 'verifying', 'verdict']
// The prototype's board is the six convergence lanes; bootstrapping has its own sheet (steps + the AC to confirm) and no
// lane of its own, so the board starts at 测试.
const BOARD_PHASES = PHASES.filter(phase => phase !== 'bootstrap')
const PHASE_ALIASES = { deploy: 'waiting-deploy', deploying: 'waiting-deploy', deployment: 'waiting-deploy', fix: 'fixing', verify: 'verifying', triageing: 'triage' }
const DONE_STATES = new Set(['done', 'completed', 'archived'])
const OPEN_STATES = new Set(['active', 'bootstrap', 'blocked', 'queued'])
const WF_SOURCES = new Set(['node', 'stage', 'default', 'pick', 'explicit-repo', 'explicit-ticket', 'explicit-text', 'inherit', 'other'])
const WF_STATES = new Set(['passed', 'failed', 'blocked', 'notrun', 'conflict', 'unverified', 'pending', 'ready',
  'dispatching', 'running', 'evaluating', 'succeeded', 'waitinghuman', 'waitingexternal', 'stale', 'stopped', 'other'])
const sourceText = (t, source) => {
  const value = String(source ?? '')
  return value ? pt(t, `ck.wf.node.source.${WF_SOURCES.has(value) ? value : 'other'}`) : ''
}
const wfStateText = (t, state) => {
  const normalized = String(state ?? 'unverified').replace(/-/g, '')
  return pt(t, `ck.wf.state.${WF_STATES.has(normalized) ? normalized : 'other'}`)
}
const wfFindingCategory = (t, category) => {
  const key = `ck.wf.finding.category.${String(category ?? 'codedefect').replace(/-/g, '')}`
  const label = pt(t, key)
  return label === key ? pt(t, 'ck.wf.finding.category.other') : label
}
const wfFindingState = (t, state) => {
  const key = `ck.wf.finding.state.${String(state ?? 'open')}`
  const label = pt(t, key)
  return label === key ? pt(t, 'ck.wf.finding.state.other') : label
}
const wfValidityText = (t, validity) => {
  const normalized = String(validity ?? '').replace(/-/g, '')
  const key = `ck.wf.validity.${normalized}`
  const label = pt(t, key)
  return label === key ? pt(t, 'ck.wf.validity.other') : label
}
const wfStageText = (t, stage) => {
  const value = String(stage ?? '')
  if (!value) return '—'
  const key = `ck.wf.stage.${value.replace(/_/g, '-')}`
  const label = pt(t, key)
  return label === key ? pt(t, 'ck.wf.stage.other', { stage: value }) : label
}
const wfRoleText = (t, role) => {
  const value = String(role ?? '')
  if (!value) return '—'
  const key = `ck.wf.role.${value.replace(/_/g, '-')}`
  const label = pt(t, key)
  return label === key ? pt(t, 'ck.wf.role.other', { role: value }) : label
}
const wfKindText = (t, kind) => {
  const value = String(kind ?? '')
  if (!value) return ''
  const key = `ck.wf.kind.${value.replace(/_/g, '-')}`
  const label = pt(t, key)
  return label === key ? pt(t, 'ck.wf.kind.other', { kind: value }) : label
}

// §13.2: `needsHuman` is the boolean, `needsHumanKind` the stable reason code (`none` when there is nothing to do).
// An older host sent the code in `needsHuman` itself, so both shapes are read and the code wins.
const needKindOf = item => {
  const kind = item?.projection?.needsHumanKind ?? item?.needsHumanKind
  if (typeof kind === 'string') return kind.toLowerCase()
  const legacy = item?.projection?.needsHuman ?? item?.needsHuman
  return typeof legacy === 'string' ? legacy.toLowerCase() : ''
}
// §13.2: the panel reads the projection; it does not keep its own copy of the host's needs vocabulary. The host says
// `needsHuman` and `state === 'blocked'`; a kind the client has never heard of still shows as 需要你 instead of 进行中.
const stateOf = goal => {
  if (goal?.stopped === true || goal?.projection?.stopped === true) return 'stopped'
  const state = String(goal?.projection?.state ?? goal?.state ?? '').toLowerCase()
  const phase = String(goal?.phase ?? goal?.projection?.phase ?? '').toLowerCase()
  const need = needKindOf(goal)
  if (DONE_STATES.has(state)) return 'done'
  if (state === 'queued' || phase === 'queued') return 'queued'
  // Bootstrap is the phase, not a need (§13.3): a self-bootstrapping delivery goal reads 自举中 with a 需要你 badge —
  // the missing spec is why someone is needed, it does not replace where the goal stands.
  if (phase === 'bootstrap' && state !== 'blocked') return 'bootstrap'
  if (state === 'blocked') return 'blocked'
  const needsHuman = goal?.projection?.needsHuman ?? goal?.needsHuman
  if (needsHuman !== undefined ? Boolean(needsHuman) : need !== 'none' && need !== '') return 'needs'
  return 'active'
}
/** The read model is `{id, projection}`; flattening keeps every helper reading one shape. */
const taskStateKeys = { passed: 'ck.task.passed', reference: 'ck.task.reference', missing: 'ck.task.missing',
  blocked: 'ck.task.blocked', defect: 'ck.task.defect', excluded: 'ck.task.excluded' }
const viewOf = item => item?.projection
  ? { id: item.id, ...item.projection, ...(item.checklist ? { checklist: item.checklist } : {}), ...(item.workflow ? { workflow: item.workflow } : {}) }
  : item
/**
 * UI-03「实时与演示」: what counts as real progress — the goal's own state, its phase, its last effective activity and
 * the tickets' lifecycle. Anything else (a re-read of the same rows) must not read as "updated".
 */
const goalSignature = goal => goal ? JSON.stringify([
  goal.state, goal.phase, goal.lastActivityAt ?? '',
  goal.progress
    ? [goal.progress.passed, goal.progress.total,
      (goal.progress.manualPending ?? []).map(ac => ac?.id),
      (goal.progress.conditions ?? []).map(row => [row?.id, row?.state])]
    : null,
  (Array.isArray(goal.tickets) ? goal.tickets : []).map(ticket => [ticket?.id, ticket?.state, ticket?.workflowNodeId]),
]) : ''
/**
 * Says "状态已更新" once a poll really moved the goal, instead of replaying every intermediate frame the spec's
 * 「断连或快照跨越多个阶段」case cannot reconstruct. A changed signature only re-renders when it changes, so a quiet
 * 30s poll keeps the workspace still.
 */
function useGoalUpdateNotice(goal) {
  const [noticeAt, setNoticeAt] = useState(null)
  const previous = useRef({ id: '', signature: '' })
  const signature = goalSignature(goal)
  const id = goal?.id ?? ''
  useEffect(() => {
    const last = previous.current
    // Another goal is not an update: moving between two goals is a navigation, not progress inside one.
    if (signature && last.signature && last.id === id && last.signature !== signature) setNoticeAt(new Date())
    previous.current = { id, signature }
  }, [id, signature])
  // A notice reports the change it announced; it is not a permanent badge, so it clears on its own.
  useEffect(() => {
    if (!noticeAt) return undefined
    const timer = setTimeout(() => setNoticeAt(null), 8000)
    return () => clearTimeout(timer)
  }, [noticeAt])
  return noticeAt
}
/** §13.3: the goal this one was cut from. `viewOf` flattens the projection, so accept either shape. */
const originOf = goal => (typeof goal?.from === 'string' && goal.from) || (typeof goal?.projection?.from === 'string' && goal.projection.from) || ''
/** The pill states the lifecycle/phase; "needs you" is a separate reason badge, so an AC-confirm goal still reads 进行中
    with a 需要你 badge instead of printing 需要你 twice. */
const pillOf = goal => (stateOf(goal) === 'needs' ? 'active' : stateOf(goal))
/** One round sentence: bootstrap has no round yet (§13.3) and a queued goal has not started one (§12), so neither prints
    "第 0 轮" as if a round had begun. */
const roundTextOf = (t, goal) => {
  const state = stateOf(goal)
  if (state === 'bootstrap') return pt(t, 'ck.roundBootstrap')
  if (state === 'queued') return pt(t, 'ck.roundQueued')
  const round = roundOf(goal)
  if (state === 'done') return pt(t, 'ck.roundDone', { round })
  const max = maxRoundsOf(goal)
  if (!(max > 0)) return pt(t, 'ck.roundOnly', { round })
  // The ledger round is the truth; a cap lowered under it is stated beside the round, never by rewinding the number.
  return round > max ? pt(t, 'ck.roundCapped', { round, max }) : pt(t, 'ck.round', { round, max })
}
// A bootstrap goal still needs a person (the spec is missing); its lifecycle stays 自举中, so the badge is separate.
const isNeeds = goal => ['needs', 'blocked'].includes(stateOf(goal))
  || (!['done', 'stopped', 'queued'].includes(stateOf(goal)) && Boolean(needKindOf(goal)) && needKindOf(goal) !== 'none')
// A queued goal is still in flight: filtering it out of「进行中」would hide the only place it appears (§12 multi-goal queue).
const isOpen = goal => !['stopped', 'done'].includes(stateOf(goal))
const needsReason = goal => goal?.projection?.needsHumanReason ?? goal?.needsHumanReason ?? needKindOf(goal)
const needsReasonI18nOf = goal => goal?.projection?.needsHumanReasonI18n ?? goal?.needsHumanReasonI18n
const needsReasonText = (t, goal) => codedText(t, needsReason(goal), needsReasonI18nOf(goal))
const nextActionI18nOf = goal => goal?.projection?.nextActionI18n ?? goal?.nextActionI18n
const nextActionText = (t, goal) => codedText(t, goal?.projection?.nextAction ?? goal?.nextAction ?? '', nextActionI18nOf(goal))
const titleOf = goal => goal?.projection?.title ?? goal?.title ?? goal?.objective ?? goal?.id
const phaseOf = goal => {
  const raw = String(goal?.phase ?? goal?.projection?.phase ?? '').toLowerCase()
  return PHASES.includes(raw) ? raw : (PHASE_ALIASES[raw] ?? (stateOf(goal) === 'bootstrap' ? 'bootstrap' : ''))
}
const roundOf = goal => Number(goal?.round ?? goal?.projection?.round ?? 0)
/** UI-03: the Host's read-only stall flag. An older Host that never sent `stall` reads as「not stalled」, never as an
 *  inferred one — the client does not compute the 24h threshold itself. */
const stallOf = goal => {
  const stall = goal?.projection?.stall ?? goal?.stall
  return stall && stall.active === true ? stall : null
}
/** Whole hours since the Host's stall clock, display only. A missing clock drops the number; it never decides `active`. */
const stallHoursOf = stall => {
  const since = Number(stall?.since)
  if (!Number.isFinite(since) || since <= 0) return null
  return Math.max(24, Math.floor((Date.now() / 1000 - since) / 3600))
}
/** The stage a stalled goal is stuck in, as words; an unknown stage id is shown as-is, never as its dictionary key. */
const stallStageTextOf = (t, goal, stall) => {
  const stage = String(stall?.stage ?? '')
  if (stage) {
    const key = `ck.phase.${stage}`, label = pt(t, key)
    return { kind: 'stage', text: label === key ? stage : label }
  }
  const round = roundOf(goal)
  return round > 0 ? { kind: 'round', text: pt(t, 'ck.roundOnly', { round }), round }
    : { kind: 'none', text: pt(t, 'ck.stall.notStarted') }
}
/** One stalled goal in the row's compact form or the sheet's full sentence; both read the same Host projection. */
const stallTextOf = (t, goal, place) => {
  const stall = stallOf(goal)
  if (!stall) return ''
  const hours = stallHoursOf(stall)
  const stage = stallStageTextOf(t, goal, stall)
  if (place === 'row') return hours === null
    ? pt(t, 'ck.stall.rowNoHours', { stage: stage.text })
    : pt(t, 'ck.stall.row', { hours, stage: stage.text })
  if (hours === null) return pt(t, 'ck.stall.sheetNoHours', { stage: stage.text })
  if (stage.kind === 'stage') return pt(t, 'ck.stall.sheetStage', { hours, stage: stage.text })
  if (stage.kind === 'round') return pt(t, 'ck.stall.sheetRound', { hours, round: stage.round })
  return pt(t, 'ck.stall.sheetNone', { hours })
}
const maxRoundsOf = goal => Number(goal?.policy?.maxRounds ?? goal?.maxRounds ?? goal?.projection?.maxRounds ?? 0)
const maxTicketsOf = goal => Number(goal?.policy?.maxTickets ?? goal?.maxTickets ?? goal?.projection?.maxTickets ?? 0)
const progressOf = goal => goal?.projection?.progress ?? goal?.progress ?? {}
/** Timestamp in milliseconds from epoch seconds, epoch milliseconds or an ISO string; 0 when unusable. */
const stampMsOf = value => {
  if (typeof value === 'number') return Number.isFinite(value) ? (Math.abs(value) < 1e12 ? value * 1000 : value) : 0
  if (typeof value !== 'string' || !value) return 0
  const numeric = Number(value)
  if (Number.isFinite(numeric)) return Math.abs(numeric) < 1e12 ? numeric * 1000 : numeric
  const parsed = Date.parse(value)
  return Number.isNaN(parsed) ? 0 : parsed
}
const attentionImpactOf = item => {
  const explicit = Number(item?.impact)
  if (Number.isFinite(explicit) && explicit >= 0 && explicit <= 3) return explicit
  if (item?.kind === 'compliance') return 3
  return item?.scope === 'goal' ? 0 : item?.scope === 'node' ? 1 : 2
}
const compareCodePoints = (left, right) => {
  const a = String(left ?? ''), b = String(right ?? '')
  return a === b ? 0 : a < b ? -1 : 1
}
const attentionSinceMs = item => { const ms = stampMsOf(item?.since); return ms > 0 ? ms : Number.POSITIVE_INFINITY }
/**
 * Host 投影缺 `attention` 时的兼容回退：用同一份 needsHumanKind 与 projection 字段拼出最小待办项。
 * 新 Host 直接给 `attention`，这份回退只服务于旧 Host 与既有夹具，不引入新的判断口径。
 */
const attentionFallbackOf = goal => {
  const kind = needKindOf(goal)
  if (!kind || kind === 'none') return []
  if (kind === 'workflow-human') {
    const waiting = (Array.isArray(goal?.workflow?.nodes) ? goal.workflow.nodes : [])
      .filter(node => node && node.status === 'waiting-human')
      .map(node => ({ id: `node:${node.id}`, kind: 'workflow-node', scope: 'node', nodeId: node.id }))
    if (goal?.workflow?.readProblem) waiting.unshift({ id: 'workflow-ledger', kind: 'workflow-human', scope: 'goal' })
    if (waiting.length) return waiting
  }
  if (kind === 'ac-confirm') {
    const manual = Array.isArray(goal?.progress?.manualPending) ? goal.progress.manualPending : []
    const items = manual.filter(ac => ac && (ac.id ?? ac.acId)).map(ac => ({ id: `ac:${ac.id ?? ac.acId}`,
      kind: 'ac-confirm', scope: 'goal', acId: ac.id ?? ac.acId, title: ac.title ?? '' }))
    if (items.length) return items
  }
  return [{ id: `need:${kind}`, kind, scope: 'goal' }]
}
const attentionItemsOf = goal => {
  const raw = Array.isArray(goal?.attention) ? goal.attention : attentionFallbackOf(goal)
  return raw.filter(item => item && typeof item === 'object' && item.id && item.kind)
}
const phaseTextOf = (t, stage) => {
  const key = `ck.phase.${stage}`
  return stage ? (pt(t, key) === key ? stage : pt(t, key)) : ''
}
const attentionItemView = (t, goal, raw) => {
  const kind = String(raw?.kind ?? '')
  const scope = raw?.scope === 'node' ? 'node' : 'goal'
  const contract = goal?.workflow?.contract ?? {}
  const target = String(raw?.target ?? contract.target ?? '')
  const revision = raw?.revision ?? contract.revision ?? null
  const since = raw?.since ?? goal?.lastActivityAt ?? null
  const base = { key: `attention:${goal.id}:${raw?.id ?? kind}`,
    id: String(raw?.id ?? `need:${kind}`), source: 'goal', kind, scope, since, goalId: goal.id,
    impact: attentionImpactOf(raw),
    target, revision: revision === null || revision === undefined ? null : revision }
  if (kind === 'ac-confirm') {
    const acId = String(raw?.acId ?? '')
    const listed = Array.isArray(goal?.progress?.manualPending) ? goal.progress.manualPending : []
    const title = String(raw?.title ?? '') || listed.find(ac => String(ac?.id ?? ac?.acId ?? '') === acId)?.title || acId
    return { ...base, acId, title, label: pt(t, 'ck.needs.kind.acConfirm'),
      action: pt(t, 'ck.needs.action.reviewAc'), detail: acId }
  }
  if (kind === 'workflow-node') {
    const node = (Array.isArray(goal?.workflow?.nodes) ? goal.workflow.nodes : [])
      .find(entry => String(entry?.id ?? '') === String(raw?.nodeId ?? ''))
    const stage = String(raw?.stage ?? node?.lifecycleStage ?? '')
    const role = String(raw?.role ?? node?.taskRole ?? '')
    const summary = node ? codedText(t, node.summary, node.summaryI18n) : ''
    const stageText = phaseTextOf(t, stage)
    // D-01：Host 按节点 lastError.reasonI18n 投影可读原因；旧 Host 缺字段时仍回退到摘要/角色文案。
    const blockTitle = codedText(t, raw?.title ?? '', raw?.titleI18n)
    const blockReason = codedText(t, raw?.reason ?? '', raw?.reasonI18n)
      || (node ? codedText(t, node.lastError?.reason ?? '', node.lastError?.reasonI18n) : '')
    const blockDetail = codedText(t, raw?.detail ?? '', raw?.detailI18n)
    const roleLabel = role ? wfRoleText(t, role) : ''
    const nodeFallback = wfStageText(t, stage || raw?.nodeId)
    const title = blockTitle || summary || (roleLabel && roleLabel !== '—' ? roleLabel : '') || stageText || nodeFallback || String(raw?.nodeId ?? '')
    const detail = [blockReason, blockDetail].filter(Boolean).join(' · ')
      || [stageText, roleLabel && roleLabel !== '—' && roleLabel !== title ? roleLabel : ''].filter(Boolean).join(' · ')
    return { ...base, nodeId: raw?.nodeId, title, label: pt(t, 'ck.needs.kind.workflowNode'),
      action: pt(t, 'ck.needs.action.openNode'), detail }
  }
  if (kind === 'workflow-human' || kind === 'workflow-ledger') {
    const problem = goal?.workflow?.readProblem
      ? codedText(t, goal.workflow.readProblem, goal.workflow.readProblemI18n) : ''
    return { ...base, title: pt(t, 'ck.needs.ledger.title'), label: pt(t, 'ck.needs.kind.ledger'),
      action: pt(t, 'ck.needs.action.openLedger'), detail: problem }
  }
  if (kind === 'compliance') {
    const detail = String(raw?.detail ?? raw?.message ?? '')
    return { ...base, title: pt(t, 'ck.needs.compliance.title'), label: pt(t, 'ck.needs.kind.compliance'),
      action: pt(t, 'ck.needs.action.openGoal'), detail }
  }
  if (kind === 'spec-missing' || kind === 'spec-parse-error' || kind === 'spec-incomplete') {
    const error = raw?.error ?? goal?.specs?.error
    const path = String(raw?.path ?? goal?.specs?.path ?? '')
    const where = error ? `${error.file ?? path}${error.line ? `:${error.line}` : ''}` : path
    const labelKey = kind === 'spec-missing' ? 'ck.needs.kind.specMissing'
      : kind === 'spec-parse-error' ? 'ck.needs.kind.specParseError' : 'ck.needs.kind.specIncomplete'
    const titleKey = kind === 'spec-missing' ? 'ck.needs.specMissing.title'
      : kind === 'spec-parse-error' ? 'ck.needs.specParseError.title' : 'ck.needs.specIncomplete.title'
    return { ...base, title: pt(t, titleKey), label: pt(t, labelKey),
      action: pt(t, 'ck.needs.action.openGoal'), detail: where }
  }
  if (kind === 'spec-drift') {
    return { ...base, title: pt(t, 'ck.needs.specDrift.title'), label: pt(t, 'ck.needs.kind.specDrift'),
      action: pt(t, 'ck.needs.action.openGoal'), detail: (Array.isArray(raw?.acIds) ? raw.acIds : []).join(' ') }
  }
  if (kind === 'repo-missing') {
    return { ...base, title: pt(t, 'ck.needs.repoMissing.title'), label: pt(t, 'ck.needs.kind.repoMissing'),
      action: pt(t, 'ck.needs.action.openGoal'), detail: String(raw?.repo ?? goal?.repo ?? '') }
  }
  if (kind === 'round-limit' || kind === 'ticket-limit') {
    const labelKey = kind === 'round-limit' ? 'ck.needs.kind.roundLimit'
      : 'ck.needs.kind.ticketLimit'
    const titleKey = kind === 'round-limit' ? 'ck.needs.roundLimit.title'
      : 'ck.needs.ticketLimit.title'
    const max = raw?.max
    return { ...base, title: pt(t, titleKey), label: pt(t, labelKey), action: pt(t, 'ck.needs.action.openGoal'),
      detail: max !== null && max !== undefined ? pt(t, 'ck.needs.limitMax', { max }) : '' }
  }
  if (kind === 'stopped') {
    return { ...base, title: pt(t, 'ck.needs.stopped.title'), label: pt(t, 'ck.needs.kind.stopped'),
      action: pt(t, 'ck.needs.action.openGoal'), detail: '' }
  }
  if (kind === 'ac-unknown') {
    return { ...base, title: pt(t, 'ck.needs.acUnknown.title'), label: pt(t, 'ck.needs.kind.acUnknown'),
      action: pt(t, 'ck.needs.action.openGoal'), detail: '' }
  }
  const reason = needsReasonText(t, goal)
  return { ...base, title: reason || kind, label: pt(t, 'ck.needs.kind.generic'),
    action: pt(t, 'ck.needs.action.openGoal'), detail: '' }
}
const inboxAttentionItemView = (t, raw, ticketId, goalId, ticketTitles) => {
  const kind = String(raw?.kind ?? 'ticket')
  const stableKey = `inbox:${String(raw?.dedupeKey ?? '').trim()
    || `${ticketId || raw?.id || 'unknown'}:${kind}:${raw?.id ?? ''}`}`
  const impact = attentionImpactOf(raw)
  if (kind === 'stale-decision') {
    const oldVersion = String(raw?.refs?.oldVersion ?? '')
    const newVersion = String(raw?.refs?.newVersion ?? '')
    const inputKind = String(raw?.refs?.inputKind ?? '')
    const reason = String(raw?.refs?.reasonCode ?? '')
    return { key: stableKey, dedupeKey: raw?.dedupeKey, id: String(raw?.id ?? ''), source: 'inbox', kind,
      scope: 'ticket', ticketId, runId: '', goalId: goalId ?? '', title: pt(t, 'ck.stale.inbox.title', { old: oldVersion, new: newVersion }),
      label: pt(t, 'ck.needs.kind.staleDecision'),
      action: goalId ? pt(t, 'ck.needs.action.openGoal') : pt(t, 'ck.needs.action.openTicket'),
      detail: pt(t, 'ck.stale.inbox.detail', { kind: inputKind, reason }),
      target: newVersion, revision: null, since: raw?.createdAt ?? raw?.updatedAt ?? null, impact }
  }
  const labelKey = kind === 'gate' ? 'ck.needs.kind.gate'
    : kind === 'accept' ? 'ck.needs.kind.accept'
      : kind === 'publish' ? 'ck.needs.kind.publish'
        : kind === 'merge' ? 'ck.needs.kind.merge' : 'ck.needs.kind.ticket'
  const title = String(ticketTitles.get(ticketId) ?? '').trim()
    || (t.lang === 'zh' ? String(raw?.title ?? '').trim() : '') || ticketId || String(raw?.id ?? '')
  return { key: stableKey, dedupeKey: raw?.dedupeKey, id: String(raw?.id ?? ''), source: 'inbox', kind,
    scope: 'ticket', ticketId, runId: raw?.refs?.runId ?? '', goalId: goalId ?? '', title,
    label: pt(t, labelKey), action: pt(t, 'ck.needs.action.openTicket'), detail: '', target: '', revision: null,
    since: raw?.createdAt ?? raw?.updatedAt ?? null, impact }
}
const compareAttentionItems = (pinned) => (left, right) => {
  const leftPin = pinned.has(left.key) ? 0 : 1
  const rightPin = pinned.has(right.key) ? 0 : 1
  if (leftPin !== rightPin) return leftPin - rightPin
  const impact = attentionImpactOf(left) - attentionImpactOf(right)
  if (impact !== 0) return impact
  const leftSince = attentionSinceMs(left), rightSince = attentionSinceMs(right)
  if (leftSince !== rightSince) return leftSince < rightSince ? -1 : 1
  return compareCodePoints(left.key, right.key)
}
const buildAttentionGroups = ({ t, goals, inboxItems, ticketTitles, pins = [] }) => {
  const goalById = new Map(goals.map(goal => [goal.id, goal]))
  const ticketGoal = new Map()
  for (const goal of goals) {
    for (const ticket of Array.isArray(goal?.tickets) ? goal.tickets : []) {
      if (ticket?.id) ticketGoal.set(String(ticket.id), goal.id)
    }
  }
  const groups = new Map()
  const groupOf = goalId => {
    const key = goalId || '__unlinked__'
    let group = groups.get(key)
    if (!group) {
      const goal = goalId ? goalById.get(goalId) : undefined
      group = { key, goalId: goalId || '', title: goal ? titleOf(goal) : pt(t, 'ck.needs.unlinked'), items: [] }
      groups.set(key, group)
    }
    return group
  }
  for (const goal of goals) {
    // 与目标表「需要你」筛选同口径：已停止/已完成的目标走各自的状态区，不重复列进待办板。
    if (!isNeeds(goal)) continue
    for (const raw of attentionItemsOf(goal)) {
      const item = attentionItemView(t, goal, raw)
      if (item) groupOf(goal.id).items.push(item)
    }
  }
  for (const raw of inboxItems) {
    if (!raw || raw.blocking !== true || raw.resolvedAt) continue
    const ticketId = raw.refs?.ticketId ? String(raw.refs.ticketId) : ''
    const explicit = raw.refs?.goalId ? String(raw.refs.goalId) : ''
    const goalId = explicit && goalById.has(explicit) ? explicit : (ticketGoal.get(ticketId) ?? '')
    groupOf(goalId).items.push(inboxAttentionItemView(t, raw, ticketId, goalId, ticketTitles))
  }
  const pinned = new Set(Array.isArray(pins) ? pins : [])
  const compare = compareAttentionItems(pinned)
  const list = [...groups.values()].filter(group => group.items.length).map(group => {
    const items = [...group.items].sort(compare)
    return {
      ...group,
      items,
      rank: Math.min(...items.map(attentionImpactOf)),
      since: Math.min(...items.map(attentionSinceMs)),
      pinned: items.some(item => pinned.has(item.key)),
    }
  })
  return list.sort((left, right) => compare(left.items[0], right.items[0])
    || compareCodePoints(left.key, right.key))
}
const scopeIdsOf = goal => (Array.isArray(goal?.scope) ? goal.scope : [])
  .map(entry => (typeof entry === 'string' ? entry : entry?.uc))
  .filter(Boolean)
/** The same range as the modal edits it: a narrowed UC carries its AC ids after it (`UC-100 AC-100-1`). */
const scopeTextOf = goal => (Array.isArray(goal?.scope) ? goal.scope : [])
  .map(entry => (typeof entry === 'string'
    ? entry
    : [entry?.uc, ...(Array.isArray(entry?.acIds) ? entry.acIds : [])].filter(Boolean).join(' ')))
  .filter(Boolean)
  .join(', ')
/** Parse that text back into `[{uc, acIds}]`: rebuilding it as `{uc, acIds: []}` would widen an AC-narrowed range. */
const scopeOfText = text => String(text ?? '').split(/[,，\n]/)
  .map(raw => raw.trim().split(/\s+/).filter(Boolean))
  .filter(tokens => tokens.length)
  .map(tokens => (/^AC-/i.test(tokens[0])
    ? { uc: '', acIds: tokens.map(token => token.toUpperCase()) }
    : { uc: tokens[0], acIds: tokens.slice(1).map(token => token.toUpperCase()) }))

const stateMeta = {
  queued: { tone: 'outline', icon: 'clock' },
  bootstrap: { tone: 'info', icon: 'shield' },
  active: { tone: 'success', icon: 'play' },
  needs: { tone: 'warning', icon: 'user' },
  stopped: { tone: 'danger', icon: 'stop' },
  done: { tone: 'success', icon: 'check' },
  blocked: { tone: 'warning', icon: 'blocked' },
}

function StatePill({ goal }) {
  const { t } = usePanel()
  const state = pillOf(goal)
  const meta = stateMeta[state] ?? stateMeta.active
  return <Tag tone={meta.tone} title={pt(t, `ck.state.${state}`)}><StatusIcon state={state === 'done' ? 'done' : state === 'blocked' || state === 'needs' ? 'warning' : state === 'stopped' ? 'error' : state === 'queued' ? 'queued' : 'ongoing'} size={10} />{pt(t, `ck.state.${state}`)}</Tag>
}

/** 目标表：契约 FIRST VIEWPORT 的七列（目标 / 工单 / 状态·阶段 / 负责人 / 最近活动 / 待办），
   行可点，选中行 2px 蓝线，详情进右侧抽屉。 */
const OWNER_SLUGS = new Set(['implementer', 'reviewer', 'coordinator', 'investigator', 'tester', 'generalist'])
const ownerOf = (t, goal) => {
  const bot = Array.isArray(goal?.participants) ? goal.participants[0]?.bot : ''
  if (bot) {
    const slug = String(bot).trim().toLowerCase()
    return OWNER_SLUGS.has(slug) ? pt(t, `ck.owner.${slug}`) : String(bot)
  }
  return isNeeds(goal) ? pt(t, 'ck2.you') : ''
}

/** 待办：与「需要你」工作台同口径，含工作流人工节点、人工 AC 待确认与未收口现象。 */
const todoCountOf = (goal) => {
  const manual = Array.isArray(goal?.progress?.manualPending) ? goal.progress.manualPending.length : 0
  const issues = Array.isArray(goal?.issues)
    ? goal.issues.filter(issue => issue && !['fixed', 'verified', 'resolved', 'done'].includes(String(issue.state))).length
    : 0
  const attention = isNeeds(goal) ? attentionItemsOf(goal).length : 0
  return Math.max(attention, manual + issues)
}

/** UI-01/UI-02「需要你」工作台：按目标分组的待办项，每项都是同一目标/工单的直达入口。 */
function NeedsBoard({ groups, reminders = [], error, loading, onOpenItem, onOpenGoal, onRetry,
  pins = [], pinsSupported = false, pinBusy, onTogglePin, onOpenDecision, reminderBusy, onReadReminder, onCloseReminder }) {
  const { t } = usePanel()
  const total = groups.reduce((sum, group) => sum + group.items.length, 0)
  const pinnedSet = new Set(Array.isArray(pins) ? pins : [])
  if (!total && !error && !reminders.length) return null
  const decisionStatusKey = status => `ck.reminders.status.${['pending', 'resolved', 'expired'].includes(status) ? status : 'pending'}`
  return <section className="sa-needs" aria-label={pt(t, 'ck.needs.title')}>
    <div className="sa-needs-head" title={total ? pt(t, 'ck.needs.sortBasis') : undefined}>
      <span className="sa-needs-title">{pt(t, 'ck.needs.title')}</span>
      <span className="sa-count" data-empty={total ? 'false' : 'true'}>{total}</span>
      <span className="sa-hint sa-needs-hint">{pt(t, 'ck.needs.hint')}</span>
    </div>
    {total ? <p className="sa-sr-only sa-needs-basis">{pt(t, 'ck.needs.sortBasis')}</p> : null}
    {error ? <div className="sa-needs-error" role="alert">
      <span>{pt(t, 'ck.needs.error')}</span>
      <Button size="sm" variant="ghost" disabled={loading} onClick={onRetry}>{pt(t, 'ck.needs.retry')}</Button>
    </div> : null}
    {groups.map(group => <div key={group.key} className="sa-needs-group">
      <div className="sa-needs-group-head">
        {group.goalId ? <span className="sa-mono sa-needs-group-id">{group.goalId}</span> : null}
        <span className="sa-needs-group-title">{group.title}</span>
        <span className="sa-hint sa-needs-group-count">{pt(t, 'ck.needs.groupCount', { count: group.items.length })}</span>
        {group.goalId && onOpenGoal
          ? <Button size="sm" variant="ghost" onClick={() => onOpenGoal(group.goalId)}>{pt(t, 'ck.needs.openGoal')}</Button>
          : null}
      </div>
      <ul className="sa-needs-list">
        {group.items.map(item => {
          const isPinned = pinnedSet.has(item.key)
          const isBusy = Boolean(pinBusy?.has?.(item.key))
          const impact = attentionImpactOf(item)
          return <li key={item.key}>
          <div className="sa-needs-row" data-pinned={isPinned ? 'true' : 'false'}>
            <button type="button" className="sa-needs-item" onClick={() => onOpenItem?.(item, group.goalId)}
              aria-label={`${item.label}：${item.title}（${item.action}）`}>
              <span className="sa-needs-item-main">
                <span className="sa-needs-item-top">
                  <span className="sa-needs-kind">{item.label}</span>
                  {isPinned ? <span className="sa-needs-pinned-tag">{pt(t, 'ck.needs.pinnedTag')}</span> : null}
                  <span className="sa-needs-item-title">{item.title}</span>
                </span>
                <span className="sa-needs-item-meta">
                  <span className="sa-needs-impact" data-impact={impact}>{pt(t, `ck.needs.impact.${impact}`)}</span>
                {item.ticketId ? <span className="sa-mono">{item.ticketId}</span> : null}
                {item.detail ? <span className="sa-needs-detail">{item.detail}</span> : null}
                {item.since ? <span className="sa-needs-since"><span>{pt(t, 'ck.needs.waiting')}</span> <When at={item.since} /></span> : null}
                </span>
              </span>
              <span className="sa-needs-action">{item.action}</span>
            </button>
            {pinsSupported && onTogglePin
              ? <button type="button" className="sa-needs-pin" aria-pressed={isPinned ? 'true' : 'false'}
                aria-label={pt(t, isPinned ? 'ck.needs.unpinAria' : 'ck.needs.pinAria', { title: item.title })}
                aria-busy={isBusy ? 'true' : undefined} disabled={isBusy}
                onClick={() => onTogglePin(item, !isPinned)}>
                {pt(t, isPinned ? 'ck.needs.unpin' : 'ck.needs.pin')}
              </button>
              : null}
          </div>
        </li>
        })}
      </ul>
    </div>)}
    {reminders.length ? <div className="sa-reminders" aria-label={pt(t, 'ck.reminders.title')}>
      <div className="sa-reminders-head">
        <span className="sa-needs-title">{pt(t, 'ck.reminders.title')}</span>
        <span className="sa-hint sa-reminders-note">{pt(t, 'ck.reminders.readonlyNote')}</span>
      </div>
      {reminders.map(reminder => {
        const busy = Boolean(reminderBusy?.has?.(reminder.id))
        return <article key={reminder.id} className="sa-reminder">
          <div className="sa-reminder-head">
            <span className="sa-reminder-title">{reminder.priority ? `${reminder.priority} · ` : ''}{pt(t, 'ck.reminders.title')}</span>
            {reminder.createdAt ? <span className="sa-needs-since"><When at={reminder.createdAt} /></span> : null}
            <span className="sa-reminder-actions">
              <Button size="sm" variant="ghost" disabled={busy || Boolean(reminder.readAt)}
                onClick={() => onReadReminder?.(reminder)}>
                {pt(t, reminder.readAt ? 'ck.reminders.readDone' : 'ck.reminders.read')}
              </Button>
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => onCloseReminder?.(reminder)}>
                {pt(t, 'ck.reminders.close')}
              </Button>
            </span>
          </div>
          <ul className="sa-reminder-decisions">
            {reminder.decisions.map(decision => <li key={decision.decisionKey} className="sa-reminder-decision">
              <span className="sa-reminder-decision-main">
                <span className="sa-needs-item-title">{decision.title || decision.decisionKey}</span>
                {decision.ticketCode ? <span className="sa-mono">T-{decision.ticketCode}</span> : null}
                <span className="sa-reminder-status" data-status={decision.status ?? 'pending'}>
                  {pt(t, decisionStatusKey(decision.status))}
                </span>
              </span>
              <button type="button" className="sa-reminder-open" onClick={() => onOpenDecision?.(decision)}
                aria-label={pt(t, 'ck.reminders.decisionAria', { title: decision.title || decision.decisionKey }) + ` · ${pt(t, 'ck.reminders.openPath')}`}>
                {pt(t, 'ck.reminders.openPath')}
              </button>
            </li>)}
          </ul>
        </article>
      })}
    </div> : null}
  </section>
}

/** Queue rows that belong to no goal (group messages without the 目标： prefix, for example). Host rows carry `goal: null`;
 *  also treat a dangling goal id as unlinked so a stale cache cannot hide the Ticket. */
function unlinkedTicketRows(goals, queue) {
  const known = new Set(goals.map(goal => goal?.id).filter(Boolean))
  return [...(queue?.values?.() ?? [])].filter(row => row?.ticket && (!row.goal || !known.has(row.goal)))
}

function GoalTable({ goals, queue, filter, onFilter, selectedId, onSelect, onNew, compact = false,
  attentionGroups = [], inboxError, inboxLoading, onOpenAttention, onOpenGoal, onRetryInbox, onOpenTicket,
  attentionPins, pinsSupported = false, pinBusy, onTogglePin, mergedReminders = [], onOpenDecision,
  reminderBusy, onReadReminder, onCloseReminder }) {
  const { t } = usePanel()
  // 计数与筛选口径沿用原侧栏：进行中＝未收口/未停止；需要你＝needs/blocked；已停止＝stopped。
  const counts = { all: goals.length, active: goals.filter(isOpen).length, needs: goals.filter(isNeeds).length,
    stopped: goals.filter(goal => stateOf(goal) === 'stopped').length }
  // Newest goal first. Host projections carry `createdAt` in Unix seconds; older hosts (and fixtures) may omit it, so
  // fall back to the last effective activity. Accept ISO strings too, because read models and older fixtures use both.
  const newestFirst = (left, right) => {
    const leftAt = stampMsOf(left?.createdAt) || stampMsOf(left?.lastActivityAt)
    const rightAt = stampMsOf(right?.createdAt) || stampMsOf(right?.lastActivityAt)
    return rightAt - leftAt || String(right?.id ?? '').localeCompare(String(left?.id ?? ''))
  }
  const matched = filter === 'needs' ? goals.filter(isNeeds) : filter === 'active' ? goals.filter(isOpen)
    : filter === 'stopped' ? goals.filter(goal => stateOf(goal) === 'stopped') : goals
  const visible = [...matched].sort(newestFirst)
  const filters = [
    { value: 'all', label: pt(t, 'ck.filter.all'), count: counts.all },
    { value: 'active', label: pt(t, 'ck.filter.active'), count: counts.active },
    { value: 'needs', label: pt(t, 'ck.filter.needs'), count: counts.needs },
    { value: 'stopped', label: pt(t, 'ck.filter.stopped'), count: counts.stopped },
  ]
  const unlinked = unlinkedTicketRows(goals, queue)
  return <section className="sa-ck2" aria-label={pt(t, 'ck.railTitle')}>
    <div className="sa-ck2-bar">
      <span className="sa-ck2-bar-title">{pt(t, 'ck.railTitle')}</span>
      <div className="sa-ck2-chips" role="tablist" aria-label={pt(t, 'ck.railTitle')}>
        {filters.map(item => <button key={item.value} type="button" role="tab" aria-selected={filter === item.value ? 'true' : 'false'}
          data-filter={item.value} className="sa-ck2-chip" onClick={() => onFilter(item.value)}>
          {item.label}<span className="sa-mono sa-ck2-chip-count">{item.count}</span>
        </button>)}
      </div>
      <span className="sa-ck2-meta sa-mono">{pt(t, 'ck2.count', { count: visible.length })}</span>
      {onNew ? <Button variant="primary" size="sm" onClick={onNew}>{pt(t, 'ck.newGoal')}</Button> : null}
    </div>
    {!compact
      ? <NeedsBoard groups={attentionGroups} error={inboxError} loading={inboxLoading}
        onOpenItem={onOpenAttention} onOpenGoal={onOpenGoal} onRetry={onRetryInbox}
        pins={attentionPins} pinsSupported={pinsSupported} pinBusy={pinBusy} onTogglePin={onTogglePin}
        reminders={mergedReminders} onOpenDecision={onOpenDecision} reminderBusy={reminderBusy}
        onReadReminder={onReadReminder} onCloseReminder={onCloseReminder} />
      : null}
    <div className="sa-ck2-grid">
      <div className="sa-ck2-head" aria-hidden="true">
        <span>{pt(t, 'ck2.col.goal')}</span>
        <span>{pt(t, 'ck2.col.ticket')}</span>
        <span>{pt(t, 'ck2.col.state')}</span>
        <span>{pt(t, 'ck2.col.owner')}</span>
        <span>{pt(t, 'ck2.col.activity')}</span>
        <span className="sa-ck2-head-num">{pt(t, 'ck2.col.todo')}</span>
      </div>
      {visible.length ? visible.map(goal => {
        const ticket = phaseLaneTickets(goal, queue)[0] ?? null
        const phase = phaseOf(goal)
        const progress = progressOf(goal)
        const passed = Number(progress.passed ?? 0), total = Number(progress.total ?? 0)
        const pct = total > 0 ? Math.min(100, Math.round(passed / total * 100)) : 0
        const todo = todoCountOf(goal)
        const owner = ownerOf(t, goal)
        const selected = goal.id === selectedId
        // UI-03: the row's `aria-label` hides its own text from a screen reader, so the stall sentence gets a stable id
        // and the button points at it. The text sits in the state cell: the narrow layout hides `when`/owner, not this.
        const stall = stallTextOf(t, goal, 'row')
        // The id is an HTML/ARIA reference, so keep it legal even for an imported goal id that is not `G-000001`.
        const stallId = stall ? `sa-ck2-stall-${String(goal.id).replace(/[^A-Za-z0-9_-]+/g, '-')}` : undefined
        return <button key={goal.id} type="button" className="sa-ck2-row"
          aria-current={selected ? 'true' : undefined}
          aria-label={pt(t, 'ck2.openGoal', { id: goal.id })}
          aria-describedby={stallId}
          onClick={() => onSelect(goal.id)}>
          <span className="sa-ck2-main">
            <b className="sa-ck2-title">{titleOf(goal)}</b>
            <span className="sa-ck2-sub">
              <span className="sa-mono">{goal.id}</span>
              <span aria-hidden="true"> · </span>{pt(t, goal?.mode === 'delivery' ? 'ck.mode.delivery' : 'ck.mode.loop')}
              <span aria-hidden="true"> · </span>{roundTextOf(t, goal)}
              {[goal?.repo, goal?.env].filter(Boolean).length ? <>
                <span aria-hidden="true"> · </span>{[goal?.repo, goal?.env].filter(Boolean).join(' · ')}
              </> : null}
            </span>
            {compact ? <span className="sa-goal-rail-state"><StatePill goal={goal} /><span>{nextActionText(t, goal)}</span></span> : null}
            {total > 0 ? <span className="sa-ck2-ac">
              <span className="sa-ck2-ac-track" aria-hidden="true"><i style={{ width: `${pct}%` }} /></span>
              <span className="sa-mono" title={progress.readProblem ? pt(t, 'ck.progress.unavailable') : undefined}>{progress.readProblem ? '—' : passed}/{total} AC</span>
            </span> : null}
          </span>
          <span className="sa-mono sa-ck2-ticket">{ticket?.id ?? '—'}</span>
          <span className="sa-ck2-state">
            <StatePill goal={goal} />
            {phase ? <small className="sa-ck2-phase">{pt(t, `ck.phase.${phase}`)}</small> : null}
            {stall ? <span className="sa-ck2-stall" id={stallId}>{stall}</span> : null}
          </span>
          <span className="sa-ck2-owner">{owner || '—'}</span>
          <span className="sa-ck2-when">{goal?.lastActivityAt ? <When at={goal.lastActivityAt} /> : '—'}</span>
          <span className="sa-mono sa-ck2-todo" aria-label={pt(t, 'ck2.col.todo')}>{todo || '—'}</span>
        </button>
      }) : <p className="sa-hint sa-ck2-empty">{pt(t, goals.length ? 'ck.railEmpty' : 'ck.unlinked.noGoals')}</p>}
    </div>
    {unlinked.length ? <div className="sa-ck2-unlinked">
      <div className="sa-ck2-bar">
        <span className="sa-ck2-bar-title">{pt(t, 'ck.needs.unlinked')}</span>
        <span className="sa-ck2-meta sa-mono">{pt(t, 'ck.unlinked.count', { count: unlinked.length })}</span>
      </div>
      <p className="sa-hint sa-ck2-unlinked-hint">{pt(t, 'ck.unlinked.hint')}</p>
      <div className="sa-ck2-unlinked-list">
        {unlinked.map(row => {
          const state = String(row.state ?? '')
          const shared = state ? pt(t, `ticketState.${state}`) : ''
          const stateLabel = shared && shared !== `ticketState.${state}` ? shared : state
          const base = ticketBaseView({ status: state })
          const view = ticketStatus({ status: state })
          const tone = view.tone || ''
          return <button key={row.ticket} type="button" className="sa-ck2-unlinked-row" data-ticket-id={row.ticket}
            title={pt(t, 'ck.tickets.open', { id: row.ticket })}
            onClick={() => onOpenTicket?.(row.ticket)}>
            <span className="sa-ck2-main">
              <b className="sa-ck2-title">{row.title || row.ticket}</b>
              <span className="sa-ck2-sub">
                <span className="sa-mono">{row.ticket}</span>
                {row.bot ? <><span aria-hidden="true"> · </span>{String(row.bot)}</> : null}
                {row.repo ? <><span aria-hidden="true"> · </span><span className="sa-mono">{String(row.repo)}</span></> : null}
              </span>
            </span>
            <span className="sa-ck2-state">
              {state ? <span className={`state ${tone}`}><i aria-hidden="true" /><StatusIcon state={state === 'stopped' ? 'warning' : base.state} size={13} />{stateLabel}</span> : null}
            </span>
            <span className="sa-ck2-when">{row.updatedAt ? <When at={row.updatedAt} /> : '—'}</span>
          </button>
        })}
      </div>
    </div> : null}
    <p className="rail-note sa-ck2-note sa-hint">{pt(t, 'ck2.railNote')}</p>
  </section>
}

const phaseLaneTickets = goalTickets

/**
 * Prototype card: id + (member view) phase chip + bot in the top row, the first AC as a `tag`, then the state dot and
 * age. The id stays in one place — the top row — with the full value in the open button's title (§13.4).
 */
function TicketCard({ ticket, onOpen, showPhase = false, goalId }) {
  const { t } = usePanel()
  const acIds = Array.isArray(ticket.acIds) ? ticket.acIds.filter(Boolean).map(String) : []
  const acLabel = acIds.length > 1 ? `${acIds[0]} +${acIds.length - 1}` : acIds[0]
  const state = String(ticket.state ?? '')
  // The shared vocabulary names every Ticket status in both languages (`live-ui.js ticketState`); printing the raw code
  // put `merged` / `awaiting-answer` on a Chinese card.
  const shared = state ? pt(t, `ticketState.${state}`) : ''
  const stateLabel = shared && shared !== `ticketState.${state}` ? shared : state
  const base = ticketBaseView({ status: state })
  const view = ticketStatus({ status: state })
  const tone = view.tone || ''
  const iconState = state === 'stopped' ? 'warning' : base.state
  return <button type="button" data-ticket-id={ticket.id} className="sa-ck-ticket card"
    data-group={view.group} data-tone={tone} data-state={base.key}
    onClick={() => onOpen(ticket.id)} title={pt(t, 'ck.tickets.open', { id: ticket.id })}>
    <span className="sa-ck-ticket-top card-top">
      <span className="sa-mono card-id">{ticket.id}</span>
      {showPhase && state ? <span className={`phase-chip ${tone}`}>{stateLabel}</span> : null}
      {ticket.bot
        ? <span className="card-bot" title={String(ticket.bot)}><span className="bot-mini" aria-hidden="true">{String(ticket.bot).slice(0, 1).toUpperCase()}</span></span>
        : null}
    </span>
    <span className="sa-ck-ticket-title card-title">{ticket.title}</span>
    <span className="sa-ck-ticket-meta card-meta">
      {acLabel ? <span className="tag">{acLabel}</span> : null}
      {goalId ? <span className="sa-mono">{goalId}</span> : null}
      {ticket.candidate ? <span className="sa-mono" title={ticket.candidate}>{String(ticket.candidate).slice(0, 12)}</span> : null}
    </span>
    <span className="sa-ck-ticket-foot card-foot">
      {state ? <span className={`state ${tone}`}><i aria-hidden="true" /><StatusIcon state={iconState} size={13} />{stateLabel}</span> : null}
      {ticket.updatedAt ? <span className="card-age"><When at={ticket.updatedAt} /></span> : null}
    </span>
  </button>
}

function PhaseLanes({ goal, queue, onOpen }) {
  const { t } = usePanel()
  // §13.4: the prototype's board can be read by phase or by member. Phase answers "where is it stuck"; member answers
  // "who is holding what" — the same ticket set, grouped once, no second request.
  const [group, setGroup] = useState(() => recallPageState('cockpit-board')?.group === 'member' ? 'member' : 'phase')
  const motion = useBoardMotion(goal.id)
  const current = phaseOf(goal)
  const tickets = phaseLaneTickets(goal, queue)
  const activity = Array.isArray(goal?.activity) ? goal.activity.length : Array.isArray(goal?.corrections) ? goal.corrections.length : 0
  const bots = goalMembers(goal, tickets).map(item => item.bot)
  if (tickets.some(ticket => !ticket.bot)) bots.push('')
  // Each Ticket sits in the lane its own status points at, not the lane the goal happens to be in: one goal can hold a
  // merged Ticket waiting on a deploy next to one still being fixed, and putting both in "修复" hides the wait.
  const STAGE_ORDER = ['bootstrap', 'requirements', 'investigate', 'design', 'development', 'implement',
    'triage', 'fixing', 'review', 'testing', 'verification', 'verifying', 'waiting-deploy', 'acceptance',
    'delivery', 'verdict', 'unknown-stage']
  const stageRank = stage => {
    const idx = STAGE_ORDER.indexOf(String(stage ?? ''))
    return idx >= 0 ? idx : STAGE_ORDER.length
  }
  const explicitStages = tickets.some(ticket => ticket.lifecycleStage)
  const rawStages = explicitStages ? [...new Set([...(goal.workflow?.nodes ?? []).map(node => node.lifecycleStage),
    ...tickets.map(ticket => ticket.lifecycleStage)].filter(Boolean))] : BOARD_PHASES
  const stages = explicitStages ? [...rawStages].sort((left, right) => stageRank(left) - stageRank(right)) : rawStages
  if (explicitStages && tickets.some(ticket => !ticket.lifecycleStage)) stages.push('unknown-stage')
  const stageLabel = stage => {
    if (stage === 'unknown-stage') return pt(t, 'ck.board.unknownStage')
    const key = `ck.phase.${stage}`, label = pt(t, key)
    return label === key ? stage : label
  }
  const laneOf = ticket => {
    if (explicitStages) return ticket.lifecycleStage || 'unknown-stage'
    const status = String(ticket?.state ?? ticket?.status ?? '')
    if (goal.phase === 'bootstrap' && /起草用例规格|方法初始化/.test(String(ticket?.title ?? ''))) return 'bootstrap'
    if (['merged', 'ci-pending', 'ci-failed', 'deploy-pending', 'pushed'].includes(status)) return 'waiting-deploy'
    if (status === 'deployed') return 'verifying'
    if (status === 'accepted') return 'verdict'
    if (['queued', 'pending'].includes(status)) return 'testing'
    if (['failed', 'deploy-failed', 'stopped'].includes(status)) return 'fixing'
    return current || 'fixing'
  }
  const laneStatusOf = items => {
    if (!items.length) return null
    const states = items.map(ticket => String(ticket?.state ?? ticket?.status ?? ''))
    if (states.some(state => ['failed', 'ci-failed', 'deploy-failed'].includes(state))) return 'error'
    if (states.some(state => ['workflow-held', 'gate-blocked', 'awaiting-answer', 'ci-passed', 'mr-open', 'merged',
      'deployed', 'merge-blocked', 'waiting'].includes(state))) return 'warning'
    if (states.some(state => ['working', 'running', 'preparing', 'pushed', 'ci-pending', 'deploy-pending', 'merge-pending'].includes(state))) return 'ongoing'
    if (states.some(state => ['queued', 'ready'].includes(state))) return 'queued'
    if (states.every(state => ['closed', 'dismissed', 'accepted', 'done'].includes(state))) return 'done'
    return 'idle'
  }
  const lanes = group === 'phase'
    ? stages.map((phase, index) => ({ key: phase, no: String(index + 1).padStart(2, '0'),
      label: stageLabel(phase), tickets: tickets.filter(ticket => laneOf(ticket) === phase),
      history: 0,
      current: explicitStages ? (goal.workflow?.nodes ?? []).some(node => node.lifecycleStage === phase
        && ['running', 'dispatching', 'blocked', 'waiting-human', 'waiting-external'].includes(node.status)) : phase === current }))
      .map(lane => ({ ...lane, tone: laneStatusOf(lane.tickets) }))
    : bots.map((bot, index) => ({ key: bot, no: String(index + 1).padStart(2, '0'), label: bot || pt(t, 'ck.board.unassigned'),
      tickets: tickets.filter(ticket => (ticket.bot || '') === bot), history: bot ? memberHistory(tickets, bot).length : 0, current: false }))
      .map(lane => ({ ...lane, tone: laneStatusOf(lane.tickets) }))
  const headNote = group === 'phase'
    ? pt(t, 'ck.board.byPhase', { count: tickets.length }) : pt(t, 'ck.board.byMember', { count: lanes.length })
  return <section {...motion} className="sa-ck-board board" aria-label={pt(t, 'ck.board.title')}>
    <div className="sa-ck-board-head board-head">
      <span className="sa-ck-board-title board-title">{pt(t, 'ck.board.title')}
        <span className="sa-hint board-hint">{headNote}</span></span>
      <div className="board-tools">
        <span className="seg" role="group" aria-label={pt(t, 'ck.board.group')}>
          {[{ value: 'phase', label: pt(t, 'ck.board.phase') }, { value: 'member', label: pt(t, 'ck.board.member') }]
            .map(option => <button key={option.value} type="button" aria-pressed={group === option.value}
              className={group === option.value ? 'is-active' : undefined}
              onClick={() => { setGroup(option.value); rememberPageState('cockpit-board', { group: option.value }) }}>{option.label}</button>)}
        </span>
        <span className="sa-hint sa-ck-board-activity">{pt(t, 'ck.board.activity', { count: activity })}</span>
      </div>
    </div>
    {group === 'member'
      ? <div className="bot-lanes">
          {lanes.map(lane => <div key={lane.key} className="bot-lane" data-tone={lane.tone ?? undefined} data-history={lane.history ? 'true' : undefined}>
            <div className="bot-lane-label">
              <span className="node-avatar" aria-hidden="true">{String(lane.label).slice(0, 2)}</span>
              {lane.tone ? <StatusIcon state={lane.tone} size={13} /> : null}
              <span className="bot-label-body">
                <span className="bot-name">{lane.label}</span>
                <span className="bot-role">{pt(t, 'ck.board.memberItems', { count: lane.tickets.length })}
                  {lane.history ? <span className="bot-history"> · {pt(t, 'ck.board.memberHistory', { count: lane.history })}</span> : null}</span>
              </span>
            </div>
            <div className="bot-lane-track">
              {lane.tickets.length
                ? lane.tickets.map(ticket => <TicketCard key={ticket.id} ticket={ticket} goalId={goal.id} onOpen={onOpen} />)
                : <span className="bot-empty">{pt(t, 'ck.collab.idle')}</span>}
            </div>
          </div>)}
        </div>
      : <div className="sa-ck-lanes lanes" data-group={group} style={{ gridTemplateColumns: `repeat(${lanes.length}, minmax(224px, 1fr))` }}>
          {lanes.map(lane => <div key={lane.key} className={`sa-ck-lane lane${lane.current ? ' is-hot' : ''}`}
            data-current={lane.current ? 'true' : undefined}
            data-group={group}
            data-tone={lane.tone ?? undefined}
            aria-current={lane.current ? 'step' : undefined}>
            <div className="sa-ck-lane-head lane-head">
              <span className="sa-ck-lane-no lane-no">{lane.no}</span>
              {lane.tone ? <StatusIcon state={lane.tone} size={13} /> : null}
              <span className="sa-ck-lane-label lane-name">{lane.label}</span>
              {lane.tickets.length ? <span className="sa-count sa-ck-lane-count lane-count">{lane.tickets.length}</span> : null}
            </div>
            <div className="sa-ck-lane-tickets lane-body">
              {lane.tickets.length
                ? lane.tickets.map(ticket => <TicketCard key={ticket.id} ticket={ticket} goalId={goal.id} onOpen={onOpen} />)
                : <div className="lane-empty">{pt(t, 'ck.lane.empty')}</div>}
            </div>
          </div>)}
        </div>}
    {group === 'phase' && current && !explicitStages
      ? <span className="sa-hint sa-ck-lane-hint lane-hint">{pt(t, 'ck.currentPhase', { phase: pt(t, `ck.phase.${current}`) })}</span>
      : null}
  </section>
}

const TYPE_ROWS = [
  { key: 'unit', aliases: ['单测', '单元', 'unit', 'unit-test', 'unitTest'] },
  { key: 'contract', aliases: ['契约', 'contract'] },
  { key: 'uat', aliases: ['UAT', 'uat', 'e2e'] },
  { key: 'manual', aliases: ['人工', 'manual', 'human'] },
]

function pairOf(byType, aliases) {
  if (Array.isArray(byType)) {
    const hit = byType.find(row => row && aliases.includes(String(row.type ?? row.key ?? row.label)))
    return hit ? [Number(hit.passed ?? 0), Number(hit.total ?? 0)] : undefined
  }
  if (!byType || typeof byType !== 'object') return undefined
  for (const alias of aliases) {
    const value = byType[alias]
    if (Array.isArray(value)) return [Number(value[0] ?? 0), Number(value[1] ?? 0)]
    if (value && typeof value === 'object') return [Number(value.passed ?? 0), Number(value.total ?? 0)]
  }
  return undefined
}

function ManualBlock({ goal, confirm, requestEvidence, refresh, busy, disabled }) {
  const { t, call } = usePanel()
  const progress = progressOf(goal)
  const [pending, setPending] = useState(undefined)
  const [text, setText] = useState('')
  const [checked, setChecked] = useState(false)
  const [status, setStatus] = useState('idle')
  const [problem, setProblem] = useState('')
  const [receipt, setReceipt] = useState(undefined)
  const [evidenceAc, setEvidenceAc] = useState(undefined)
  const [evidenceText, setEvidenceText] = useState('')
  const [evidenceStatus, setEvidenceStatus] = useState('idle')
  const [evidenceProblem, setEvidenceProblem] = useState('')
  const [evidenceReceipt, setEvidenceReceipt] = useState(undefined)
  const inFlight = useRef(false)
  const evidenceInFlight = useRef(false)
  const generation = useRef(0)
  useEffect(() => {
    generation.current += 1
    setPending(undefined); setText(''); setChecked(false); setStatus('idle'); setProblem(''); setReceipt(undefined)
    setEvidenceAc(undefined); setEvidenceText(''); setEvidenceStatus('idle'); setEvidenceProblem(''); setEvidenceReceipt(undefined)
    return () => { generation.current += 1 }
  }, [goal.id])
  const versioned = goal.workflow?.legacy === false
  const contract = versioned ? goal.workflow?.contract : undefined
  const reviewUnavailable = versioned && (!contract || goal.workflow?.pending || goal.workflow?.readProblem
    || contract.specDrift || !contract.target || !contract.confirmedAt)
  const manual = (Array.isArray(goal?.manualAcs) ? goal.manualAcs : Array.isArray(progress.manualPending) ? progress.manualPending : [])
    .filter(ac => ac && typeof ac === 'object' && (ac.id ?? ac.acId))
  const evidence = (Array.isArray(goal?.acEvidence) ? goal.acEvidence : []).filter(item => item && item.text)
  const changed = Boolean(pending && (pending.goalId !== goal.id || pending.expectedRevision !== contract?.revision
    || pending.expectedTarget !== contract?.target))
  const evidenceChanged = Boolean(evidenceAc && (evidenceAc.goalId !== goal.id
    || evidenceAc.expectedRevision !== contract?.revision || evidenceAc.expectedTarget !== contract?.target))
  const locked = status === 'sending' || status === 'checking' || status === 'unknown'
  const evidenceLocked = evidenceStatus === 'sending'
  useEffect(() => { if (changed) setChecked(false) }, [changed])
  const wfAcs = Array.isArray(goal.workflow?.acs) ? goal.workflow.acs : []
  const hasEvidenceEntry = acId => {
    const row = wfAcs.find(item => String(item?.id ?? '').toLowerCase() === String(acId).toLowerCase())
    return versioned && Boolean(contract) && Boolean(row)
      && Object.prototype.hasOwnProperty.call(row, 'evidenceRequest')
      && typeof requestEvidence === 'function'
  }
  const open = (acId, result) => {
    setText(''); setChecked(false); setProblem(''); setReceipt(undefined); setStatus('idle')
    setPending({ acId, result, goalId: goal.id, expectedRevision: contract?.revision, expectedTarget: contract?.target,
      requestId: `ac-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}` })
  }
  const submit = async () => {
    if (!pending || inFlight.current || changed || reviewUnavailable || disabled || busy || !checked || !text.trim() || locked) return
    const token = generation.current
    const intent = JSON.stringify({ acId: pending.acId, result: pending.result, goalId: pending.goalId,
      expectedRevision: pending.expectedRevision, expectedTarget: pending.expectedTarget, evidence: text.trim() })
    const requestId = pending.lastIntent === undefined || pending.lastIntent === intent
      ? pending.requestId : `ac-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
    const request = { ...pending, requestId, lastIntent: intent }
    setPending(request)
    inFlight.current = true; setStatus('sending'); setProblem('')
    try {
      const data = await confirm(request, text.trim())
      if (generation.current !== token) return
      if (contract && !matchesAcReceipt(data?.receipt, request, text)) {
        setStatus('unknown'); setProblem(pt(t, 'ck.review.unknown')); return
      }
      setReceipt(data?.receipt ? { ...data.receipt, replayed: data.replayed === true || data.receipt.replayed === true } : data?.receipt)
      setStatus('saved')
    } catch (error) {
      if (generation.current !== token) return
      // A definite HTTP rejection is retryable after correction. A lost response may already have committed.
      const code = Number(error?.status ?? error?.details?.status ?? 0)
      setStatus(code >= 400 && code < 500 ? 'rejected' : 'unknown')
      setProblem(errorTextOf(error))
    } finally { inFlight.current = false }
  }
  const reconcile = async () => {
    if (!pending || inFlight.current || !contract) return
    const token = generation.current
    inFlight.current = true; setStatus('checking')
    try {
      const data = await call('GET engine/goal/:id/validations', { id: pending.goalId })
      if (generation.current !== token) return
      const found = (data.records ?? []).find(row => matchesAcReceipt(row, pending, text))
      if (found) { setReceipt({ ...found, goalId: pending.goalId }); setStatus('saved'); setProblem(''); void refresh?.() }
      else if (data.unreadable || data.legacy) { setStatus('unknown'); setProblem(pt(t, 'ck.review.unknown')) }
      else { setStatus('retry'); setProblem(pt(t, 'ck.review.notFound')) }
    } catch (error) {
      if (generation.current === token) { setStatus('unknown'); setProblem(errorTextOf(error)) }
    } finally { inFlight.current = false }
  }
  const close = () => { if (!inFlight.current && (status !== 'unknown' || !contract)) setPending(undefined) }
  const openEvidence = ac => {
    setEvidenceText(''); setEvidenceProblem(''); setEvidenceReceipt(undefined); setEvidenceStatus('idle')
    setEvidenceAc({ acId: ac.id ?? ac.acId, title: ac.title ?? ac.label ?? '', goalId: goal.id,
      expectedRevision: contract?.revision, expectedTarget: contract?.target,
      requestId: `evr-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}` })
  }
  const closeEvidence = () => { if (!evidenceInFlight.current && evidenceStatus !== 'sending') setEvidenceAc(undefined) }
  const rotateEvidenceRequest = () => setEvidenceAc(current => current ? { ...current,
    expectedTarget: contract?.target, expectedRevision: contract?.revision,
    requestId: `evr-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}` } : current)
  const submitEvidence = async () => {
    const note = evidenceText.trim()
    if (!evidenceAc || evidenceInFlight.current || evidenceChanged || reviewUnavailable || disabled || busy
      || !note || evidenceLocked || typeof requestEvidence !== 'function') return
    const token = generation.current
    const intent = JSON.stringify({ acId: evidenceAc.acId, note, expectedRevision: evidenceAc.expectedRevision,
      expectedTarget: evidenceAc.expectedTarget, goalId: evidenceAc.goalId })
    const requestId = evidenceAc.lastIntent === undefined || evidenceAc.lastIntent === intent
      ? evidenceAc.requestId : `evr-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
    const request = { ...evidenceAc, requestId, lastIntent: intent }
    setEvidenceAc(request)
    evidenceInFlight.current = true; setEvidenceStatus('sending'); setEvidenceProblem('')
    try {
      const data = await requestEvidence({ acId: request.acId, note,
        expectedRevision: request.expectedRevision, expectedTarget: request.expectedTarget,
        requestId: request.requestId })
      if (generation.current !== token) return
      setEvidenceReceipt(data?.receipt ? { ...data.receipt, replayed: data.replayed === true || data.receipt.replayed === true } : data?.receipt)
      setEvidenceStatus('saved')
    } catch (error) {
      if (generation.current !== token) return
      setEvidenceStatus('rejected'); setEvidenceProblem(errorTextOf(error))
    } finally { evidenceInFlight.current = false }
  }
  const needUnknown = needKindOf(goal) === 'ac-unknown' || progress.acUnknown === true
  const needAcConfirm = needKindOf(goal) === 'ac-confirm' && Boolean(needsReason(goal))
  if (!manual.length && !evidence.length && !pending && !evidenceAc && !needUnknown && !needAcConfirm && !reviewUnavailable) {
    return null
  }
  return <div className="sa-ck-manual">
    <div className="sa-ck-manual-head">{pt(t, 'ck.progress.manualPending')}
      <span className="sa-count" data-empty={manual.length ? 'false' : 'true'}>{manual.length}</span>
    </div>
    {manual.length ? manual.map(ac => <div key={ac.id ?? ac.acId} className="sa-ck-manual-row"
      data-attention-id={`ac:${ac.id ?? ac.acId}`}>
      <span className="sa-mono">{ac.id ?? ac.acId}</span>
      <span className="sa-ck-manual-title">{ac.title ?? ac.label ?? ''}</span>
      <Button size="sm" variant="outline" disabled={busy || disabled || Boolean(reviewUnavailable)} onClick={() => open(ac.id ?? ac.acId, 'passed')}>{pt(t, 'ck.action.passed')}</Button>
      <Button size="sm" variant="ghost" disabled={busy || disabled || Boolean(reviewUnavailable)} onClick={() => open(ac.id ?? ac.acId, 'failed')}>{pt(t, 'ck.action.failed')}</Button>
      {hasEvidenceEntry(ac.id ?? ac.acId)
        ? <Button size="sm" variant="ghost" disabled={busy || disabled || Boolean(reviewUnavailable)} onClick={() => openEvidence(ac)}>{pt(t, 'ck.evidence.action')}</Button>
        : null}
    </div>) : <p className="sa-hint">{needKindOf(goal) === 'ac-confirm' && needsReason(goal) ? needsReasonText(t, goal) : pt(t, 'ck.progress.manualEmpty')}</p>}
    {reviewUnavailable ? <p role="alert" className="sa-hint">{pt(t, 'ck.review.unavailable')}</p> : null}
    {(needKindOf(goal) === 'ac-unknown' || progress.acUnknown === true) ? <p className="sa-hint">{pt(t, 'ck.progress.acUnknown')}</p> : null}
    {evidence.length ? <div className="sa-ck-ac-evidence conf-ac-evidence">
      <div className="sa-ck-manual-head sa-ck-ac-evidence-head">{pt(t, 'ck.progress.acEvidence')}</div>
      {evidence.slice(0, 6).map(item => <div key={`${item.acId}-${item.at ?? ''}`} className="sa-ck-ac-evidence-row report-ev">
        <span className="sa-mono">{item.acId}</span><span>{item.text}</span>{item.at ? <When at={item.at} /> : null}
      </div>)}
    </div> : null}
    <Modal open={Boolean(pending)} onClose={close} title={pt(t, status === 'saved' ? 'ck.review.receipt' : 'ck.confirm.title')}
      className="sa-ac-review" closeLabel={t('cancel')}
      footer={<>
        <Button variant="ghost" size="sm" disabled={inFlight.current || (status === 'unknown' && Boolean(contract))} onClick={close}>{pt(t, 'ck.confirm.cancel')}</Button>
        {status === 'unknown' ? <Button variant="outline" size="sm" onClick={reconcile}>{pt(t, 'ck.review.recheck')}</Button> : null}
        {status !== 'saved' ? <Button variant="primary" size="sm" disabled={locked || busy || disabled || changed || !checked || !text.trim()
          || Boolean(reviewUnavailable)} onClick={submit}>{pt(t, status === 'sending' ? 'ck.review.sending' : 'ck.confirm.submit')}</Button> : null}
      </>}>
      <div className="sa-ac-review-grid">
        <section className="sa-ac-review-context">
          <h3>{pending?.acId}</h3>
          <p>{manual.find(ac => (ac.id ?? ac.acId) === pending?.acId)?.title ?? ''}</p>
          <dl className="sa-ac-review-facts">
            <dt>{pt(t, 'ck2.col.goal')}</dt><dd>{goal.id} · {titleOf(goal)}</dd>
            <dt>{pt(t, 'ck.review.version')}</dt><dd className="sa-mono">{pending?.expectedTarget || pt(t, 'ck.review.legacy')}
              {pending?.expectedRevision != null ? ` · r${pending.expectedRevision}` : ''}</dd>
            <dt>{pt(t, 'ck.review.effect')}</dt><dd>{pt(t, 'ck.review.effectHint')}</dd>
          </dl>
          {(goal.workflow?.acs ?? []).filter(ac => ac.id === pending?.acId).map(ac => <p key={ac.id}>
            {codedText(t, ac.reason, ac.reasonI18n) || ac.state}</p>)}
          {changed ? <div role="alert" className="sa-ac-review-warning">
            <p>{pt(t, 'ck.review.changed', { target: contract?.target || '—', revision: contract?.revision ?? '—' })}</p>
            <Button variant="outline" size="sm" disabled={locked} onClick={() => {
              setPending({ ...pending, expectedTarget: contract?.target, expectedRevision: contract?.revision,
                requestId: `ac-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}` })
              setChecked(false); setStatus('idle'); setProblem('')
            }}>{pt(t, 'ck.review.current')}</Button>
          </div> : null}
          <p className="sa-hint">{pt(t, 'ck.review.identity')}</p>
        </section>
        <section className="sa-ac-review-decision">
          {status === 'saved' ? <div role="status" className="sa-ac-receipt">
            <h3>{pt(t, 'ck.action.confirmed', { ac: pending?.acId, result: pt(t, `ck.action.${pending?.result}`) })}</h3>
            {receipt ? <dl className="sa-ac-review-facts">
              <dt>{pt(t, 'ck.review.record')}</dt><dd className="sa-mono">{receipt.id}</dd>
              <dt>{pt(t, 'ck.review.actor')}</dt><dd>{receipt.by?.id ?? receipt.verifier?.id}</dd>
              <dt>{pt(t, 'ck.review.version')}</dt><dd className="sa-mono">{receipt.target} · r{receipt.contractRevision}</dd>
              <dt>{pt(t, 'ck.confirm.label')}</dt><dd>{receipt.observed}</dd>
              <dt>{pt(t, 'ck.review.at')}</dt><dd><When at={receipt.at} /></dd>
            </dl> : <p>{pt(t, 'ck.review.legacySaved')}</p>}
            {receipt?.replayed === true
              ? <p role="status" className="sa-hint">{pt(t, 'ck.review.replayed')}</p> : null}
          </div> : <>
            <p>{pt(t, 'ck.confirm.hint', { ac: pending?.acId ?? '', result: pending ? pt(t, `ck.confirm.result.${pending.result}`) : '' })}</p>
            <textarea className="sa-textarea" rows={5} name="ac-evidence" autoComplete="off" maxLength={1000} value={text} disabled={locked || status === 'retry'} aria-label={pt(t, 'ck.confirm.label')}
              placeholder={pt(t, 'ck.confirm.placeholder')} onChange={event => setText(event.target.value)} />
            <label className="sa-ac-review-check"><input type="checkbox" checked={checked} disabled={locked || changed || status === 'retry'} onChange={event => setChecked(event.target.checked)} />{pt(t, 'ck.review.checked')}</label>
            <p className="sa-hint sa-mono">{pending?.requestId}</p>
          </>}
          {problem ? <p role="alert" className="sa-ac-review-warning">{problem}</p> : null}
          {status === 'unknown' ? <p className="sa-hint">{pt(t, 'ck.review.unknown')}</p> : null}
        </section>
      </div>
    </Modal>
    <Modal open={Boolean(evidenceAc)} onClose={closeEvidence}
      title={pt(t, evidenceStatus === 'saved' ? 'ck.evidence.receiptTitle' : 'ck.evidence.title')}
      className="sa-ac-review" closeLabel={t('cancel')}
      footer={evidenceStatus === 'saved'
        ? <Button variant="primary" size="sm" onClick={closeEvidence}>{pt(t, 'ck.confirm.cancel')}</Button>
        : <>
          <Button variant="ghost" size="sm" disabled={evidenceLocked} onClick={closeEvidence}>{pt(t, 'ck.confirm.cancel')}</Button>
          <Button variant="primary" size="sm" disabled={evidenceLocked || busy || disabled || evidenceChanged
            || !evidenceText.trim() || Boolean(reviewUnavailable)} onClick={submitEvidence}>
            {pt(t, evidenceStatus === 'sending' ? 'ck.evidence.sending' : 'ck.evidence.submit')}</Button>
        </>}>
      <div className="sa-ac-review-grid">
        <section className="sa-ac-review-context">
          <h3>{evidenceAc?.acId}</h3>
          <p>{evidenceAc?.title ?? ''}</p>
          <dl className="sa-ac-review-facts">
            <dt>{pt(t, 'ck2.col.goal')}</dt><dd>{goal.id} · {titleOf(goal)}</dd>
            <dt>{pt(t, 'ck.review.version')}</dt><dd className="sa-mono">{evidenceAc?.expectedTarget || pt(t, 'ck.review.legacy')}
              {evidenceAc?.expectedRevision != null ? ` · r${evidenceAc.expectedRevision}` : ''}</dd>
            <dt>{pt(t, 'ck.evidence.effect')}</dt><dd>{pt(t, 'ck.evidence.effectHint')}</dd>
          </dl>
          {evidenceChanged ? <div role="alert" className="sa-ac-review-warning">
            <p>{pt(t, 'ck.evidence.changed', { target: contract?.target || '—', revision: contract?.revision ?? '—' })}</p>
            <Button variant="outline" size="sm" disabled={evidenceLocked} onClick={() => {
              rotateEvidenceRequest(); setEvidenceStatus('idle'); setEvidenceProblem('')
            }}>{pt(t, 'ck.review.current')}</Button>
          </div> : null}
          <p className="sa-hint">{pt(t, 'ck.review.identity')}</p>
        </section>
        <section className="sa-ac-review-decision">
          {evidenceStatus === 'saved' ? <div role="status" className="sa-ac-receipt">
            <h3>{pt(t, 'ck.evidence.receiptTitle')}</h3>
            {evidenceReceipt ? <dl className="sa-ac-review-facts">
              <dt>{pt(t, 'ck.review.record')}</dt><dd className="sa-mono">{evidenceReceipt.id ?? '—'}</dd>
              <dt>{pt(t, 'ck.evidence.ac')}</dt><dd className="sa-mono">{evidenceReceipt.acId ?? evidenceAc?.acId}</dd>
              <dt>{pt(t, 'ck.evidence.note')}</dt><dd>{evidenceReceipt.note ?? '—'}</dd>
              <dt>{pt(t, 'ck.review.actor')}</dt><dd>{evidenceReceipt.actor?.id ?? evidenceReceipt.actor?.kind ?? '—'}</dd>
              <dt>{pt(t, 'ck.review.version')}</dt><dd className="sa-mono">{evidenceReceipt.target ?? ''}
                {evidenceReceipt.contractRevision != null ? ` · r${evidenceReceipt.contractRevision}` : ''}</dd>
              <dt>{pt(t, 'ck.review.at')}</dt><dd>{evidenceReceipt.at ? <When at={evidenceReceipt.at} /> : '—'}</dd>
            </dl> : <p>{pt(t, 'ck.evidence.legacySaved')}</p>}
            {evidenceReceipt?.replayed === true
              ? <p role="status" className="sa-hint">{pt(t, 'ck.evidence.replayed')}</p> : null}
          </div> : <>
            <p>{pt(t, 'ck.evidence.hint', { ac: evidenceAc?.acId ?? '' })}</p>
            <label className="sa-hint sa-ac-review-label" htmlFor="sa-ac-evidence-request-note">{pt(t, 'ck.evidence.noteLabel')}</label>
            <textarea id="sa-ac-evidence-request-note" className="sa-textarea" rows={5} name="ac-evidence-request"
              autoComplete="off" maxLength={1000} value={evidenceText} disabled={evidenceLocked}
              aria-required="true" placeholder={pt(t, 'ck.evidence.notePlaceholder')}
              onChange={event => setEvidenceText(event.target.value)} />
            <p className="sa-hint">{evidenceText.trim().length}/1000</p>
          </>}
          {evidenceProblem ? <p role="alert" className="sa-ac-review-warning">{evidenceProblem}</p> : null}
        </section>
      </div>
    </Modal>
  </div>
}

/**
 * M1 目标级验证台账（T02）：逐 AC 的结论来自主机台账，界面只显示、不推导。
 * 旧目标（`legacy`）如实标历史口径；没有 `workflow` 字段时不渲染，面板对旧版 Host 保持原样。
 */
/** T04 预算一行：只显示这台台账计数与上限；`null` 上限读成「未设上限」，不显示 0。 */
function budgetText(budget) {
  const { t } = usePanel()
  if (!budget) return ''
  const limit = key => budget.limits?.[key] === undefined || budget.limits[key] === null
    ? pt(t, 'ck.wf.noBudget') : `/${budget.limits[key]}`
  return pt(t, 'ck.wf.budget', { tickets: budget.tickets ?? 0, ticketsLimit: limit('tickets'),
    runs: budget.agentRuns ?? 0, runsLimit: limit('agentRuns') })
    + (budget.tokenAccounting === 'partial' ? pt(t, 'ck.wf.partialUsage') : '')
}

function ComplianceCard({ goal }) {
  const { t } = usePanel()
  const compliance = goal?.compliance
  if (!compliance || typeof compliance !== 'object') return null
  const baseline = compliance.baseline ?? {}
  const scenarios = compliance.scenarios ?? {}
  const review = compliance.review ?? {}
  const gaps = Array.isArray(compliance.gaps) ? compliance.gaps : []
  const scenarioItems = Array.isArray(scenarios.items) ? scenarios.items : []
  const checks = Array.isArray(compliance.checks) ? compliance.checks : []
  const redEntries = Array.isArray(compliance.red) ? compliance.red : []
  const blocking = Array.isArray(review.blocking) ? review.blocking : []
  const evidenceRefs = Array.isArray(review.evidenceRefs) ? review.evidenceRefs : []
  const dims = ['architecture', 'contract', 'ux', 'dataEffects']
  const verdictText = key => pt(t, `ck.compliance.verdict.${String(key ?? 'missing')}`)
  const baselineLine = baseline.specId
    ? pt(t, 'ck.compliance.baselineLine', { specId: baseline.specId, version: baseline.version ?? '—',
      status: baseline.status ?? '—', risk: baseline.risk ?? '—', profile: baseline.methodProfile ?? '—' })
    : ''
  const hasIssue = compliance.compliant === false || blocking.length > 0 || gaps.length > 0 || baseline.mode === 'shadow'
  return <section className="sa-ck-wf sa-compliance" aria-label={pt(t, 'ck.compliance.title')}
    data-compliance={compliance.compliant === false ? 'false' : compliance.compliant === true ? 'true' : 'unknown'}
    data-attention-section="compliance">
    <div className="sa-ck-manual-head">
      <span className="sa-ck-evidence-title">{pt(t, 'ck.compliance.title')}</span>
      <Tag tone={compliance.compliant === true ? 'success' : compliance.compliant === false ? 'warning' : 'quiet'}>
        {compliance.compliant === true ? pt(t, 'ck.compliance.verdict.pass')
          : compliance.compliant === false ? pt(t, 'ck.compliance.verdict.fail') : t('unknown')}
      </Tag>
      <span className="sa-hint">{pt(t, 'ck.compliance.scenariosCount', {
        covered: Number(scenarios.covered ?? 0), total: Number(scenarios.total ?? 0),
        h: Number(scenarios.kinds?.H ?? 0), e: Number(scenarios.kinds?.E ?? 0), inv: Number(scenarios.kinds?.INV ?? 0) })}</span>
      <Tag tone={review.verdict === 'pass' ? 'success' : review.verdict === 'fail' ? 'danger' : 'quiet'}>
        {pt(t, 'ck.compliance.reviewVerdict', { verdict: verdictText(review.verdict) })}
      </Tag>
      {baseline.mode ? <Tag tone="quiet">{pt(t, 'ck.compliance.mode')} · {baseline.mode}</Tag> : null}
    </div>
    {blocking.length ? <div className="warn-box">{blocking.map((item, index) => <div key={index} className="warn-item">
      <Icon name="alert" size={14} /><span>{String(item)}</span></div>)}</div> : null}
    {gaps.length ? <div className="warn-box">{gaps.map((gap, index) => <div key={index} className="warn-item">
      <Icon name="alert" size={14} /><span>{typeof gap === 'string' ? gap : gap?.message ?? ''}</span></div>)}</div> : null}
    {baseline.mode === 'shadow'
      ? <div className="warn-box" role="status" data-shadow="true"><div className="warn-item">
        <Icon name="alert" size={14} /><span>{pt(t, 'ck.compliance.shadow')}</span></div></div>
      : null}
    <details className="sa-ck-fold" open={hasIssue && Boolean(blocking.length || gaps.length) ? true : undefined}>
      <summary>{pt(t, 'ck.compliance.details')}</summary>
      <div className="sa-ck-fold-body">
        <div className="sa-ck-manual-row">
          <span className="sa-ck-evidence-title">{pt(t, 'ck.compliance.baseline')}</span>
          {baselineLine
            ? <span className="sa-hint sa-mono sa-wrap">{baselineLine}</span>
            : <span className="sa-hint">{pt(t, 'ck.compliance.none')}</span>}
        </div>
        <div className="sa-ck-manual-row">
          <span className="sa-ck-evidence-title">{pt(t, 'ck.compliance.scenarios')}</span>
          <span className="sa-hint">{pt(t, 'ck.compliance.risk')} {baseline.risk ?? '—'}</span>
          {scenarioItems.length ? <ul className="sa-ck-list sa-wrap">{scenarioItems.map((item, index) => <li key={`${item?.id}-${index}`}>
            <span className="sa-mono">{item?.id}</span>
            {item?.kind ? <span className={`chip ${item.kind === 'H' ? 'info' : item.kind === 'E' ? 'warn' : 'success'}`}
              title={pt(t, `ck.kind.${item.kind}`)}>{item.kind}</span> : null}
            {item?.title ? ` ${item.title}` : ''}
            {item?.evidence ? <span className="sa-hint"> · {pt(t, 'ck.compliance.scenario.evidence', { evidence: item.evidence })}</span> : null}
            <span className={`chip ${item?.covered ? 'success' : 'warn'}`}>
              {item?.covered ? pt(t, 'ck.compliance.scenario.covered') : pt(t, 'ck.compliance.scenario.uncovered')}</span>
            {item?.red ? <span className="chip warn">{pt(t, 'ck.compliance.scenario.red')}</span> : null}
          </li>)}</ul> : <span className="sa-hint">{pt(t, 'ck.compliance.scenario.none')}</span>}
        </div>
        {redEntries.length ? <div className="sa-ck-manual-row">
          <span className="sa-ck-evidence-title">{pt(t, 'ck.compliance.red')}</span>
          <span className="sa-hint">{pt(t, 'ck.compliance.redCount', { count: redEntries.length })}</span>
          <ul className="sa-ck-list sa-wrap">{redEntries.map((entry, index) => <li key={`${entry?.command}-${index}`}>
            {pt(t, 'ck.compliance.redEntry', { scenarios: (entry?.scenarioIds ?? []).join(', ') || '—',
              command: entry?.command || '—', exitCode: entry?.exitCode ?? '—' })}
          </li>)}</ul>
        </div> : null}
        <div className="sa-ck-manual-row">
          <span className="sa-ck-evidence-title">{pt(t, 'ck.new.checks')}</span>
          {checks.length
            ? <ul className="sa-ck-list sa-wrap">{checks.map((item, index) => <li key={item?.id ?? index}>
              <b>{item?.title || item?.id}</b>{item?.command ? <span className="sa-mono"> {item.command}</span> : null}</li>)}</ul>
            : <span className="sa-hint">{pt(t, 'ck.new.checksNone')}</span>}
        </div>
        <div className="sa-ck-manual-row">
          <span className="sa-ck-evidence-title">{pt(t, 'ck.compliance.review')}</span>
          {dims.map(name => <span key={name} className={`chip ${review.dimensions?.[name]?.verdict === 'fail' ? 'warn' : 'outline'}`}>
            {pt(t, `ck.compliance.dimension.${name}`)} · {verdictText(review.dimensions?.[name]?.verdict ?? 'missing')}
          </span>)}
        </div>
        {evidenceRefs.length ? <div className="sa-ck-manual-row">
          <span className="sa-ck-evidence-title">{pt(t, 'ck.compliance.evidenceRefs')}</span>
          <span className="sa-hint sa-mono sa-wrap">{evidenceRefs.join(', ')}</span>
        </div> : null}
      </div>
    </details>
  </section>
}

function IntegrationBlock({ wf, busy, disabled, verifyIntegration, createIntegration }) {
  const { t } = usePanel()
  const integration = wf?.integration && typeof wf.integration === 'object' ? wf.integration : {}
  const items = Array.isArray(integration.items) ? integration.items : []
  const rejections = Array.isArray(integration.rejections) ? integration.rejections : []
  const current = items.find(item => item.id === integration.currentId) ?? null
  const history = items.filter(item => item.id !== integration.currentId)
  const eligible = Array.isArray(integration.eligibleChildren) ? integration.eligibleChildren : []
  const [pending, setPending] = useState(false)
  const [creating, setCreating] = useState(false)
  const [selected, setSelected] = useState([])
  const [error, setError] = useState(undefined)
  const [expandedFailures, setExpandedFailures] = useState({})
  useEffect(() => {
    setSelected(previous => previous.filter(id => eligible.some(child => child.id === id)))
  }, [eligible.map(child => child.id).join('|')])
  const canCreate = Boolean(integration.baseline ?? wf?.contract?.target)
    && integration.contractRevision !== undefined && Boolean(wf?.contract?.confirmedAt)
  const toggleChild = id => {
    setSelected(previous => previous.includes(id) ? previous.filter(value => value !== id) : [...previous, id])
  }
  const create = async () => {
    if (creating || busy || disabled || selected.length < 2 || !createIntegration) return
    setCreating(true)
    setError(undefined)
    try {
      const children = selected.map(id => eligible.find(child => child.id === id)).filter(Boolean).map(child => ({
        id: child.id, commit: child.commit, tree: child.tree, digest: child.digest,
        baseSha: child.baseSha ?? integration.baseline, source: child.source,
        ...(child.verificationRef ? { verificationRef: child.verificationRef } : {}),
      }))
      const requestId = globalThis.crypto?.randomUUID?.() ?? `int-create-${Date.now()}-${Math.random().toString(36).slice(2)}`
      const result = await createIntegration({
        children, requestId,
        expectedRevision: integration.contractRevision,
        expectedTarget: integration.baseline ?? wf?.contract?.target,
      })
      if (result && result.ok === false) setError(result.error)
      else setSelected([])
    } catch (failure) { setError(failure) } finally { setCreating(false) }
  }
  const refText = refs => (Array.isArray(refs) ? refs : []).map(ref => typeof ref === 'string'
    ? ref : ref?.id ?? ref?.path ?? ref?.ref ?? JSON.stringify(ref)).join(' · ')
  const sourceText = source => typeof source === 'string' ? source
    : source && typeof source === 'object' ? (source.id ?? source.ticketId ?? source.ref ?? JSON.stringify(source)) : '—'
  const statusKey = status => ['pending', 'verifying', 'passed', 'failed', 'superseded', 'stale'].includes(status)
    ? `ck.integration.status.${status}` : 'ck.integration.status.pending'
  const statusTone = status => status === 'passed' ? 'success' : status === 'failed' ? 'danger'
    : status === 'superseded' || status === 'stale' ? 'outline' : 'warning'
  const statusIcon = status => status === 'passed' ? 'circle-check' : status === 'failed' ? 'alert-triangle'
    : status === 'superseded' || status === 'stale' ? 'history' : 'clock'
  const statusText = (status, key) => <Tag tone={statusTone(status)}>
    <Icon name={statusIcon(status)} size={12} /> {pt(t, key ?? statusKey(status))}
  </Tag>
  const verify = async () => {
    if (!current || pending) return
    setPending(true)
    setError(undefined)
    try {
      const requestId = globalThis.crypto?.randomUUID?.() ?? `int-${Date.now()}-${Math.random().toString(36).slice(2)}`
      const result = await verifyIntegration?.({ candidateId: current.id, requestId })
      if (result && result.ok === false) setError(result.error)
    } catch (failure) { setError(failure) } finally { setPending(false) }
  }
  const candidateCard = (item, historical) => {
    const binding = item.binding ?? item
    const children = Array.isArray(item.children) ? item.children : []
    const verification = item.verification ?? null
    const checks = Array.isArray(verification?.checks) ? verification.checks : []
    const failedChecks = checks.filter(check => check?.status !== 'passed' && check?.status !== 'pass' && check?.status !== 'ok')
    const hasFailureDetails = failedChecks.length > 0 || (Array.isArray(verification?.evidenceRefs) && verification.evidenceRefs.length > 0)
    const failureOpen = Boolean(expandedFailures[item.id])
    const failureDetailsId = `sa-integration-failure-${item.id}`
    return <div key={item.id} className="sa-ck-wf-fact" data-field="integration-candidate" data-history={historical ? 'true' : 'false'}>
      <div className="sa-ck-manual-head">
        <span className="sa-ck-evidence-title">{pt(t, 'ck.integration.title')}</span>
        <span role="status" aria-live="polite" aria-atomic="true" data-field="integration-status">
          {statusText(historical ? 'superseded' : item.status)}
        </span>
      </div>
      <span className="sa-hint" style={{ overflowWrap: 'anywhere' }}>
        {pt(t, 'ck.integration.bound', { count: children.length, baseline: String(binding.baseline ?? '').slice(0, 12) })}
      </span>
      <div className="sa-hint sa-mono" style={{ overflowWrap: 'anywhere' }}>{
        `${pt(t, 'ck.integration.id')}: ${item.id ?? '—'} · ${pt(t, 'ck.integration.digest')}: ${item.digest ?? binding.digest ?? '—'}`}</div>
      <div className="sa-hint sa-mono" style={{ overflowWrap: 'anywhere' }}>{
        `${pt(t, 'ck.integration.baseline')}: ${binding.baseline ?? '—'} · ${pt(t, 'ck.integration.tree')}: ${binding.tree ?? '—'}`}</div>
      {children.length ? <ul className="sa-ck-wf-integration-children">
        {children.map((child, index) => <li key={child.id ?? index} className="sa-hint sa-mono" style={{ overflowWrap: 'anywhere' }}>
          {pt(t, 'ck.integration.child', { id: child.id ?? '—', commit: child.commit ?? '—', source: sourceText(child.source) })}
        </li>)}
      </ul> : null}
      {!historical && current ? <div className="sa-ck-manual-head">
        <Button size="sm" variant="outline" disabled={busy || disabled || pending || Boolean(item.stale)} onClick={() => { void verify() }}>
          {pending ? pt(t, 'ck.integration.verify.busy')
            : pt(t, item.status === 'failed' ? 'ck.integration.verify.retry' : 'ck.integration.verify.run')}
        </Button>
        <span className="sa-hint">{pt(t, 'ck.integration.verify.independent')}</span>
      </div> : null}
      {!historical && current && (busy || disabled || pending || item.stale)
        ? <span className="sa-hint">{pending ? pt(t, 'ck.integration.verify.busy')
          : pt(t, 'ck.integration.verify.blocked')}</span> : null}
      {error ? <p className="sa-hint sa-info-warn" role="alert">{
        codedText(t, error?.error ?? error?.message ?? '', error?.errorI18n ?? error?.i18n)}</p> : null}
      {!historical && current && item.status === 'failed' ? <div className="warn-box" role="alert">
        <div className="warn-item"><Icon name="alert" size={14} /><span>{pt(t, 'ck.integration.delivery.blocked')}</span></div>
        {hasFailureDetails ? <button type="button" className="link-btn sa-ck-expand"
          data-field="integration-failure-toggle"
          aria-expanded={failureOpen ? 'true' : 'false'} aria-controls={failureDetailsId}
          onClick={() => setExpandedFailures(previous => ({ ...previous, [item.id]: !previous[item.id] }))}>
          {pt(t, failureOpen ? 'ck.integration.failure.hide' : 'ck.integration.failure.show')}
        </button> : null}
        {failureOpen && hasFailureDetails ? <div id={failureDetailsId} data-field="integration-failure-details">
          {failedChecks.length ? <div className="sa-hint" style={{ overflowWrap: 'anywhere' }}>{
            pt(t, 'ck.integration.failedChecks', { checks: failedChecks.map(check => `${check.id ?? ''}${check.detail ? ` (${check.detail})` : ''}`).join(' · ') })}</div> : null}
          {Array.isArray(verification?.evidenceRefs) && verification.evidenceRefs.length
            ? <div className="sa-hint sa-mono" style={{ overflowWrap: 'anywhere' }}>{
              pt(t, 'ck.integration.evidence', { refs: refText(verification.evidenceRefs) })}</div> : null}
        </div> : null}
      </div> : null}
      {!historical && current && item.status === 'passed' && verification
        ? <div className="sa-hint" style={{ overflowWrap: 'anywhere' }}>
          {pt(t, 'ck.integration.verify.independent')}
          {Array.isArray(verification.evidenceRefs) && verification.evidenceRefs.length
            ? ` ${pt(t, 'ck.integration.evidence', { refs: refText(verification.evidenceRefs) })}` : ''}
        </div> : null}
      {historical && item.supersededBy
        ? <span className="sa-hint sa-mono" style={{ overflowWrap: 'anywhere' }}>→ {item.supersededBy}</span> : null}
    </div>
  }
  const createBlocked = busy || disabled || creating || !createIntegration
  const createReason = createBlocked ? pt(t, 'ck.integration.create.blocked')
    : selected.length < 2 ? pt(t, 'ck.integration.create.needChildren') : ''
  const createCard = <div className="sa-ck-wf-fact" data-field="integration-create">
    <div className="sa-ck-manual-head"><span className="sa-ck-evidence-title">{pt(t, 'ck.integration.create.title')}</span></div>
    {eligible.length ? <ul className="sa-ck-wf-integration-children">
      {eligible.map(child => <li key={child.id} className="sa-hint sa-mono" style={{ overflowWrap: 'anywhere' }}>
        <label style={{ display: 'inline-flex', alignItems: 'flex-start', gap: 6, cursor: createBlocked ? 'not-allowed' : 'pointer' }}>
          <input type="checkbox" checked={selected.includes(child.id)} disabled={createBlocked}
            onChange={() => toggleChild(child.id)} />
          <span>{pt(t, 'ck.integration.child', { id: child.id ?? '—', commit: child.commit ?? '—', source: sourceText(child.source) })}</span>
        </label>
      </li>)}
    </ul> : <span className="sa-hint">{pt(t, 'ck.integration.create.empty')}</span>}
    <div className="sa-ck-manual-head">
      <Button size="sm" variant="outline" disabled={createBlocked || selected.length < 2} onClick={() => { void create() }}>
        {creating ? pt(t, 'ck.integration.create.busy') : pt(t, 'ck.integration.create.run')}
      </Button>
      {createReason ? <span className="sa-hint">{createReason}</span> : null}
    </div>
    {error ? <p className="sa-hint sa-info-warn" role="alert">{
      codedText(t, error?.error ?? error?.message ?? '', error?.errorI18n ?? error?.i18n)}</p> : null}
  </div>
  const integrationState = items.length || rejections.length ? 'active' : 'empty'
  if (!items.length && !rejections.length && eligible.length < 2) return null
  return <section className="sa-ck-wf-integration" aria-label={pt(t, 'ck.integration.title')} data-integration={integrationState}>
    <div className="sa-ck-manual-head"><span className="sa-ck-evidence-title">{pt(t, 'ck.integration.title')}</span></div>
    {!items.length && !rejections.length ? <span className="sa-hint">{pt(t, 'ck.integration.empty')}</span> : null}
    {current ? candidateCard(current, false) : null}
    {createCard}
    {rejections.length ? <div className="sa-ck-wf-integration-rejections">
      <div className="sa-ck-evidence-title">{pt(t, 'ck.integration.reject.title')}</div>
      <ul>
        {rejections.slice(0, 8).map((rejection, index) => {
          const details = rejection.details && typeof rejection.details === 'object' ? rejection.details : {}
          const labels = { code: rejection.code, values: details.values ?? details }
          const reason = codedText(t, rejection.reason ?? '', labels)
          const paths = Array.isArray(details.paths) ? details.paths : details.path ? [details.path] : []
          return <li key={rejection.id ?? index} className="sa-hint" style={{ overflowWrap: 'anywhere' }}>
            <span>{pt(t, 'ck.integration.reject.item', { at: rejection.at ?? '', reason: reason || rejection.code || '' })}</span>
            {paths.length ? <span> · {pt(t, 'ck.integration.reject.conflict', { paths: paths.join(', ') })}</span> : null}
            {details.childId || details.children
              ? <span> · {pt(t, 'ck.integration.reject.children', {
                children: Array.isArray(details.children)
                  ? details.children.map(child => `${child?.id ?? child}${child?.path ? ` [${child.path}]` : ''}${child?.source ? ` (${sourceText(child.source)})` : ''}`).join(', ')
                  : `${details.childId}${details.path ? ` [${details.path}]` : ''}${details.source ? ` (${sourceText(details.source)})` : ''}`,
              })}</span> : null}
          </li>
        })}
      </ul>
    </div> : null}
    {history.length ? <div className="sa-ck-wf-integration-history">
      <div className="sa-ck-evidence-title">{pt(t, 'ck.integration.history')}</div>
      {history.map(item => candidateCard(item, true))}
    </div> : null}
  </section>
}

function WorkflowBlock({ goal, confirmTarget, confirmScope, bindCandidate, importValidation, acceptException, acceptWorkflow, verifyIntegration, createIntegration, reconcileProgram, reconcileRun, reconcileSite, retryNode, adjustRounds, confirmAc, resolveFinding, onOpenTicket, busy, disabled, highlightAcId, onRefresh }) {
  const { t, call, notify } = usePanel()
  const wf = goal?.workflow
  const ledgerRef = useRef(null)
  const goLedger = () => {
    const el = ledgerRef.current
    if (el && typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'center' })
    const row = el?.querySelector?.('.sa-ck-ac-row:not([data-state="passed"]), .sa-ck-ac-row')
    const button = row?.querySelector?.('button:not([disabled])')
    if (button && typeof button.focus === 'function') button.focus({ preventScroll: true })
  }
  const [dialog, setDialog] = useState(undefined)
  const [target, setTarget] = useState('')
  const [reason, setReason] = useState('')
  const [reconcile, setReconcile] = useState(undefined)
  const [runReconcile, setRunReconcile] = useState(undefined)
  const [siteReconcile, setSiteReconcile] = useState(undefined)
  const [expandedNodes, setExpandedNodes] = useState({})
  const [showArchive, setShowArchive] = useState(false)
  const [staleConflict, setStaleConflict] = useState(undefined)
  const [replayNotice, setReplayNotice] = useState('')
  const [retryRequests, setRetryRequests] = useState({})
  const retriesInFlight = useRef(new Set())
  const retryGeneration = useRef(0)
  useEffect(() => {
    retryGeneration.current++
    const restored = {}
    for (const node of wf?.nodes ?? []) {
      const entry = readWorkflowDraft(`sa.nodeRetry.v2:${goal?.id}:${node.id}`)
      if (entry) restored[node.id] = { ...entry, status: entry.status === 'sending' ? 'unknown' : entry.status }
    }
    setRetryRequests(restored)
  }, [goal?.id])
  const staleAlertRef = useRef(null)
  useEffect(() => {
    if (staleConflict && typeof staleAlertRef.current?.focus === 'function') staleAlertRef.current.focus()
  }, [staleConflict])
  const reconcileInFlight = useRef(false)
  const runReconcileInFlight = useRef(false)
  const siteReconcileInFlight = useRef(false)
  useEffect(() => {
    setReconcile(current => current && current.goalId === goal?.id ? current : undefined)
    setRunReconcile(current => current && current.goalId === goal?.id ? current : undefined)
    setSiteReconcile(current => current && current.goalId === goal?.id ? current : undefined)
  }, [goal?.id])
  if (!wf) return null
  if (wf.legacy) {
    return wf.enabled
      ? <section className="sa-ck-wf" aria-label={pt(t, 'ck.wf.title')} data-attention-section="workflow"><p className="sa-hint">{pt(t, 'ck.wf.legacy')}</p></section>
      : null
  }
  if (wf.pending) return <section className="sa-ck-wf" aria-label={pt(t, 'ck.wf.title')} data-attention-section="workflow"><p className="sa-hint">{pt(t, 'ck.wf.pending')}</p></section>
  if (wf.readProblem) return <section className="sa-ck-wf" aria-label={pt(t, 'ck.wf.title')} data-attention-section="workflow">
    <p className="sa-hint sa-info-warn" role="alert">{pt(t, 'ck.wf.unavailable')} {codedText(t, wf.readProblem, wf.readProblemI18n)}</p>
  </section>
  const contract = wf.contract ?? {}
  const acs = Array.isArray(wf.acs) ? wf.acs : []
  // Host 投影给出变更节点冻结的候选（节点 outputs 优先，停在 hold 的工单兜底）；旧 Host 无此字段时按无候选处理。
  const frozenCandidate = wf.candidate && typeof wf.candidate === 'object'
    && /^[0-9a-f]{7,64}$/i.test(String(wf.candidate.commit ?? ''))
    ? { ...wf.candidate, commit: String(wf.candidate.commit) } : null
  // 待豁免集合由 Host 投影给出；旧 Host 缺字段、非数组或空数组时整块不渲染。
  const outcome = String(wf.outcome ?? 'incomplete').replace(/-/g, '')
  // 达到的终点（pr-ready / merged / deployed / completed）单独展示：链上收口不等于已合并或已部署。
  const endpoint = String(wf.endpoint ?? '')
  const endpointKey = `ck.wf.endpoint.${endpoint.replace(/-/g, '')}`
  const translatedEndpoint = endpoint ? pt(t, endpointKey) : ''
  const endpointLabel = wf.signatureProblem ? pt(t, 'ck.wf.signature.unavailable')
    : translatedEndpoint === endpointKey ? endpoint : translatedEndpoint
  const saveRetryEntry = (nodeId, entry) => {
    setRetryRequests(current => ({ ...current, [nodeId]: entry }))
    keepWorkflowDraft(`sa.nodeRetry.v2:${goal.id}:${nodeId}`, entry.status === 'saved' ? null : entry)
  }
  const checkRetryReceipt = async node => {
    const entry = retryRequests[node.id]
    const key = `${goal.id}:${node.id}`, token = retryGeneration.current
    if (!entry?.body || retriesInFlight.current.has(key)) return
    retriesInFlight.current.add(key)
    saveRetryEntry(node.id, { ...entry, status: 'checking', error: '' })
    try {
      const data = await call('GET engine/goal/:id/validations', { id: goal.id, query: { requestId: entry.body.requestId } })
      if (token !== retryGeneration.current) return
      if (data?.receiptStatus === 'committed' && data.receipt?.requestId === entry.body.requestId) {
        saveRetryEntry(node.id, { ...entry, status: 'saved', receipt: data.receipt, error: '' }); onRefresh?.()
      } else saveRetryEntry(node.id, { ...entry,
        status: data?.receiptStatus === 'absent' ? 'retry' : data?.receiptStatus === 'pending' ? 'pending' : 'unknown',
        error: pt(t, data?.receiptStatus === 'absent' ? 'ck.rounds.absent' : data?.receiptStatus === 'pending' ? 'ck.rounds.pending' : 'ck.rounds.unknown') })
    } catch (error) { if (token === retryGeneration.current) saveRetryEntry(node.id, { ...entry, status: 'unknown', error: errorTextOf(error) }) }
    finally { retriesInFlight.current.delete(key) }
  }
  const submitRetry = async node => {
    const key = `${goal.id}:${node.id}`, token = retryGeneration.current, prior = retryRequests[node.id]
    const recovering = prior?.status === 'pending'
    if (retriesInFlight.current.has(key) || busy || (!recovering && (disabled || node.retryEligibility?.allowed === false
      || ['unknown', 'checking', 'sending'].includes(prior?.status)))) return
    const request = { nodeId: node.id, expectedRevision: contract.revision, expectedTarget: String(contract.target ?? ''),
      ...(node.retryEligibility?.snapshot ? { expectedRetrySnapshot: node.retryEligibility.snapshot } : {}) }
    const sameBody = prior?.status !== 'saved' && prior?.body && JSON.stringify({ ...prior.body, requestId: undefined }) === JSON.stringify(request)
    const body = recovering ? prior.body : { ...request, requestId: sameBody ? prior.body.requestId : workflowRequestId('retry') }
    const next = { body, status: 'sending', error: '' }
    retriesInFlight.current.add(key); saveRetryEntry(node.id, next)
    try {
      const data = await retryNode?.(node.id, body)
      if (token !== retryGeneration.current) return
      if (node.retryEligibility && (!data?.receipt?.id || data.receipt.requestId !== body.requestId)) {
        saveRetryEntry(node.id, { ...next, status: 'unknown', error: pt(t, 'ck.rounds.unknown') })
      } else {
        saveRetryEntry(node.id, { ...next, status: 'saved', receipt: data?.receipt, error: '' })
        notify(pt(t, 'ck.wf.node.retriedToast', { id: node.id }))
      }
    } catch (error) {
      if (token !== retryGeneration.current) return
      const status = Number(error?.status ?? error?.httpStatus ?? 0)
      saveRetryEntry(node.id, { ...next, status: status >= 400 && status < 500 ? 'rejected' : 'unknown', error: errorTextOf(error) })
    } finally { retriesInFlight.current.delete(key) }
  }
  const open = (kind, acId, findingId) => {
    setStaleConflict(undefined)
    setReplayNotice('')
    setTarget((kind === 'confirm' || kind === 'bind') && frozenCandidate ? frozenCandidate.commit : '')
    // D-02：复核通过后可预填该 AC 的 observed/evidenceRefs 摘要，减少人工查找。
    const suggested = kind === 'ac-confirm'
      ? (wf.nodes ?? []).flatMap(node => Array.isArray(node.pendingAcs) ? node.pendingAcs : [])
        .find(item => String(item?.acId ?? '') === String(acId ?? ''))
      : null
    const importSeed = kind === 'import' ? JSON.stringify(acs.map(ac => ({
      acId: ac.id, result: 'passed', target: String(contract.target ?? ''),
      contractRevision: contract.revision, specDigest: String(contract.specDigest ?? ''),
      acDigest: String(ac.digest ?? ''), observed: '', evidenceRefs: [],
      verifier: { kind: 'program', id: 'gates' }, method: '',
    })), null, 2) : kind === 'ac-confirm' ? String(suggested?.suggestedObserved ?? '') : ''
    setReason(importSeed)
    setDialog({ kind, acId, findingId, error: '', expectedRevision: contract.revision, expectedTarget: contract.target,
      expectedFailureDigest: acs.find(ac => ac.id === acId)?.failureDigest,
      expectedFindingDigest: (wf.findings?.items ?? []).find(finding => finding.id === findingId)?.digest,
      expectedAcceptanceDigest: wf.acceptanceDigest, requestId: `${kind}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}` })
  }
  const slotNodeLabel = item => {
    const nodeId = item?.nodeId
    const node = (wf.nodes ?? []).find(entry => entry.id === nodeId)
    return node?.taskRole || node?.lifecycleStage || nodeId || pt(t, 'ck.wf.reconcile.noNode')
  }
  const reconcileErrorText = error => {
    const raw = errorTextOf(error)
    const i18n = error?.i18n ?? error?.errorI18n ?? error?.details?.i18n ?? error?.details?.errorI18n
    const label = codedText(t, raw, i18n)
    return label && label !== '[object Object]' ? label : t('unknown')
  }
  // P0：未知程序槽位（kind=program 且 state=unknown）需要人工核对才能解除占用并重试程序节点。
  const reconcilable = Array.isArray(wf.budget?.reservations)
    ? wf.budget.reservations.filter(item => item && item.kind === 'program' && item.state === 'unknown'
      && typeof item.id === 'string' && item.id.trim())
    : []
  const activeReconcile = reconcile && reconcile.goalId === goal?.id ? reconcile : undefined
  const reconcileReceipt = activeReconcile?.receipt ?? undefined
  const reconcileReasonText = String(activeReconcile?.reason ?? '').trim()
  const reconcileTooLong = reconcileReasonText.length > 500
  // UC-RUN-RECONCILE：未知 worker 运行预留（退出未确认）由 Host 投影列出，独立状态与弹窗避免影响程序槽位核对。
  const reconcilableRuns = Array.isArray(wf.unknownRunSlots)
    ? wf.unknownRunSlots.filter(item => item && typeof item.id === 'string' && item.id.trim())
    : []
  const runSnapshotText = snapshot => {
    if (!snapshot || typeof snapshot !== 'object') return ''
    const usage = snapshot.usageReported === true
      ? pt(t, 'ck.wf.runReconcile.usageReported') : pt(t, 'ck.wf.runReconcile.usageUnknown')
    return pt(t, 'ck.wf.runReconcile.snapshotSummary', {
      state: String(snapshot.state ?? 'unknown'), tokens: Number(snapshot.tokens ?? 0), usage,
    })
  }
  const activeRunReconcile = runReconcile && runReconcile.goalId === goal?.id ? runReconcile : undefined
  const runReceipt = activeRunReconcile?.receipt ?? undefined
  const runNoteText = String(activeRunReconcile?.note ?? '').trim()
  const runNoteTooLong = runNoteText.length > 500
  const siteSnapshot = (claim, key) => ({
    key: claim.key ?? key ?? '', claimId: claim.claimId, ticketId: claim.ticketId, instanceId: claim.instanceId,
    branch: claim.branch, baseSha: claim.baseSha, mode: claim.mode, attemptId: claim.attemptId,
    repo: claim.repo, path: claim.path, state: claim.state,
  })
  const activeSiteReconcile = siteReconcile && siteReconcile.goalId === goal?.id ? siteReconcile : undefined
  const siteReceipt = activeSiteReconcile?.receipt ?? undefined
  const siteNoteText = String(activeSiteReconcile?.note ?? '').trim()
  const siteNoteTooLong = siteNoteText.length > 500
  const openSiteReconcile = (item, claim) => {
    setSiteReconcile({
      goalId: goal?.id,
      claimId: claim.claimId,
      path: claim.path || item.path || '',
      ticketId: claim.ticketId || '',
      instanceId: claim.instanceId || '',
      branch: claim.branch || '',
      baseSha: claim.baseSha || '',
      mode: claim.mode || item.mode || '',
      siteReason: claim.reason || '',
      expectedRevision: wf.sites?.revision,
      expectedTarget: contract.target,
      expectedSnapshot: siteSnapshot(claim, item.key),
      outcome: 'released',
      requestId: `site-reconcile-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
      note: '',
      error: '',
      receipt: null,
      submitting: false,
    })
  }
  const closeSiteReconcile = () => {
    if (siteReconcileInFlight.current) return
    setSiteReconcile(undefined)
  }
  const submitSiteReconcile = async () => {
    const current = siteReconcile
    if (!current || current.goalId !== goal?.id || current.receipt || siteReconcileInFlight.current) return
    const textReason = String(current.note ?? '').trim()
    if (busy || disabled || !textReason || textReason.length > 500) return
    siteReconcileInFlight.current = true
    setSiteReconcile(entry => entry && entry.requestId === current.requestId ? { ...entry, submitting: true, error: '' } : entry)
    try {
      const data = await reconcileSite?.({
        claimId: current.claimId,
        outcome: current.outcome,
        reason: textReason,
        expectedRevision: current.expectedRevision,
        expectedTarget: current.expectedTarget,
        expectedSnapshot: current.expectedSnapshot,
        requestId: current.requestId,
      })
      const receipt = data?.receipt ?? data?.result?.receipt
      if (receipt && typeof receipt === 'object') {
        setSiteReconcile(entry => entry && entry.requestId === current.requestId ? { ...entry, submitting: false, receipt } : entry)
      } else {
        setSiteReconcile(entry => entry && entry.requestId === current.requestId ? { ...entry, submitting: false, error: pt(t, 'ck.wf.sites.reconcile.receiptTitle') } : entry)
      }
    } catch (error) {
      const message = reconcileErrorText(error)
      setSiteReconcile(entry => entry && entry.requestId === current.requestId ? { ...entry, submitting: false, error: message } : entry)
    } finally {
      siteReconcileInFlight.current = false
    }
  }
  const openRunReconcile = item => {
    setRunReconcile({
      goalId: goal?.id,
      slotId: item.id,
      nodeId: item.nodeId,
      nodeLabel: item.nodeLabel || '',
      ticketId: item.ticketId || '',
      runId: item.runId || '',
      runReason: item.reason || '',
      reasonI18n: item.reasonI18n,
      snapshot: item.snapshot ?? null,
      expectedRevision: contract.revision,
      expectedTarget: contract.target,
      expectedSnapshot: item.snapshot ?? null,
      outcome: 'released',
      requestId: `run-reconcile-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
      note: '',
      error: '',
      receipt: null,
      submitting: false,
    })
  }
  const closeRunReconcile = () => {
    if (runReconcileInFlight.current) return
    setRunReconcile(undefined)
  }
  const submitRunReconcile = async () => {
    const current = runReconcile
    if (!current || current.goalId !== goal?.id || current.receipt || runReconcileInFlight.current) return
    const text = String(current.note ?? '').trim()
    if (busy || disabled || !text || text.length > 500) return
    runReconcileInFlight.current = true
    setRunReconcile(entry => entry && entry.requestId === current.requestId ? { ...entry, submitting: true, error: '' } : entry)
    try {
      const data = await reconcileRun?.({
        slotId: current.slotId,
        outcome: current.outcome,
        reason: text,
        expectedRevision: current.expectedRevision,
        expectedTarget: current.expectedTarget,
        expectedSnapshot: current.expectedSnapshot,
        requestId: current.requestId,
      })
      const source = data?.receipt ?? {}
      const receipt = {
        recordId: String(source.recordId ?? source.id ?? data?.record?.id ?? ''),
        slotId: String(source.slotId ?? current.slotId),
        outcome: String(source.outcome ?? current.outcome),
        at: source.at ?? data?.record?.at ?? '',
        replayed: source.replayed === true,
      }
      setRunReconcile(entry => entry && entry.requestId === current.requestId
        ? { ...entry, submitting: false, error: '', receipt } : entry)
    } catch (error) {
      const message = reconcileErrorText(error)
      setRunReconcile(entry => entry && entry.requestId === current.requestId
        ? { ...entry, submitting: false, error: message } : entry)
    } finally {
      runReconcileInFlight.current = false
    }
  }
  const openReconcile = item => {
    setReconcile({
      goalId: goal?.id,
      slotId: item.id,
      nodeId: item.nodeId,
      expectedRevision: contract.revision,
      expectedTarget: contract.target,
      outcome: 'released',
      requestId: `prog-reconcile-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
      reason: '',
      error: '',
      receipt: null,
      submitting: false,
    })
  }
  const closeReconcile = () => {
    if (reconcileInFlight.current) return
    setReconcile(undefined)
  }
  const submitReconcile = async () => {
    const current = reconcile
    if (!current || current.goalId !== goal?.id || current.receipt || reconcileInFlight.current) return
    const text = String(current.reason ?? '').trim()
    if (busy || disabled || !text || text.length > 500) return
    reconcileInFlight.current = true
    setReconcile(entry => entry && entry.requestId === current.requestId ? { ...entry, submitting: true, error: '' } : entry)
    try {
      const data = await reconcileProgram?.({
        slotId: current.slotId,
        outcome: current.outcome,
        reason: text,
        expectedRevision: current.expectedRevision,
        expectedTarget: current.expectedTarget,
        requestId: current.requestId,
      })
      const source = data?.receipt ?? {}
      const receipt = {
        recordId: String(source.recordId ?? source.id ?? data?.record?.id ?? ''),
        slotId: String(source.slotId ?? current.slotId),
        outcome: String(source.outcome ?? current.outcome),
        at: source.at ?? data?.record?.at ?? '',
        replayed: source.replayed === true,
      }
      setReconcile(entry => entry && entry.requestId === current.requestId
        ? { ...entry, submitting: false, error: '', receipt } : entry)
    } catch (error) {
      const message = reconcileErrorText(error)
      setReconcile(entry => entry && entry.requestId === current.requestId
        ? { ...entry, submitting: false, error: message } : entry)
    } finally {
      reconcileInFlight.current = false
    }
  }
  const submit = async () => {
    if (!dialog) return
    // 409 之后旧版本的可提交状态已清除；再次点击提交是用户确认后的手动重试，绑定刷新后的当前版本。
    const expected = dialog.stale
      ? { expectedRevision: contract.revision, expectedTarget: contract.target }
      : { expectedRevision: dialog.expectedRevision, expectedTarget: dialog.expectedTarget }
    // 同一意图（同一快照与同一输入）重试复用 requestId；内容或快照变化时换新键。
    const intent = JSON.stringify({ kind: dialog.kind, acId: dialog.acId ?? null, findingId: dialog.findingId ?? null,
      target: dialog.kind === 'confirm' ? target.trim() : '', reason: reason.trim(),
      expectedRevision: expected.expectedRevision ?? null, expectedTarget: expected.expectedTarget ?? null,
      expectedFailureDigest: dialog.expectedFailureDigest ?? null, expectedFindingDigest: dialog.expectedFindingDigest ?? null,
      expectedAcceptanceDigest: dialog.expectedAcceptanceDigest ?? null })
    const requestId = dialog.lastIntent === undefined || dialog.lastIntent === intent
      ? dialog.requestId : `${dialog.kind}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
    setDialog(entry => entry ? { ...entry, requestId, lastIntent: intent } : entry)
    let records
    if (dialog.kind === 'import') {
      try {
        records = JSON.parse(reason)
        if (!Array.isArray(records)) throw new Error('records must be an array')
      } catch {
        setDialog(entry => entry ? { ...entry, error: pt(t, 'ck.wf.importInvalidJson') } : entry)
        return
      }
    }
    /** @type {any} */
    let result = false
    if (dialog.kind === 'accept') {
      result = await acceptWorkflow?.({ note: reason.trim(), ...expected,
        expectedAcceptanceDigest: dialog.expectedAcceptanceDigest, requestId })
    }
    else if (dialog.kind === 'confirm') result = await confirmTarget?.(target.trim(), contract.environment || goal.env || 'uat',
      { ...expected, requestId })
    else if (dialog.kind === 'scope') result = await confirmScope?.({ ...expected, requestId })
    else if (dialog.kind === 'bind') result = await bindCandidate?.({ candidate: target.trim(), ...expected, requestId })
    else if (dialog.kind === 'import') result = await importValidation?.({ records, ...expected, requestId })
    else if (dialog.kind === 'ac-confirm') result = await confirmAc?.({ goalId: goal?.id, acId: dialog.acId,
      result: 'passed', ...expected, requestId }, reason.trim())
    else if (dialog.kind === 'finding') result = await resolveFinding?.(dialog.findingId, reason.trim(), {
      ...expected,
      expectedFindingDigest: dialog.expectedFindingDigest, requestId })
    else result = await acceptException?.(dialog.acId, reason.trim(), { ...expected,
      expectedFailureDigest: dialog.expectedFailureDigest, requestId })
    const outcome = result && typeof result === 'object' ? result : null
    const saved = result === true || outcome?.ok === true
    if (saved) {
      if (outcome?.data?.replayed === true) setReplayNotice(pt(t, 'ck.review.replayed'))
      if (dialog.kind === 'ac-confirm') notify(pt(t, 'ck.wf.ac.confirmedToast', { ac: dialog.acId }))
      setStaleConflict(undefined); setDialog(undefined)
    }
    else if (outcome && outcome.ok === false) {
      const failure = outcome.error
      if (Number(failure?.status) === 409) {
        setStaleConflict({ message: errorTextOf(failure), code: String(failure?.details?.code ?? '') })
        // 保留 target/reason 草稿；清掉旧版本的可提交状态，等用户核对当前版本后手动重试。
        setDialog(entry => entry ? { ...entry, stale: true, expectedRevision: undefined, expectedTarget: undefined } : entry)
      } else setDialog(entry => entry ? { ...entry, error: errorTextOf(failure) } : entry)
    }
  }
  const findings = Array.isArray(wf.findings?.items) ? wf.findings.items : []
  const acceptNode = (wf.nodes ?? []).find(node => node.taskRole === 'accept' && node.kind === 'human')
  const canAccept = wf.template?.id === 'validation-only' && wf.status !== 'completed' && acceptNode
    && (wf.nodes ?? []).every(node => node.id === acceptNode.id || node.status === 'succeeded')
    && (acceptNode.dependsOn ?? []).every(id => (wf.nodes ?? []).find(node => node.id === id)?.status === 'succeeded')
    && ['passed', 'accepted-with-exceptions'].includes(wf.outcome) && !contract.specDrift && wf.acceptanceDigest
  const overviewNodes = Array.isArray(wf.nodes) ? wf.nodes : []
  const doneNodes = overviewNodes.filter(node => node.status === 'succeeded').length
  const execution = wf.executionSummary
  const currentNode = overviewNodes.find(node => ['dispatching', 'running', 'evaluating'].includes(node.status))
    ?? overviewNodes.find(node => ['waiting-human', 'waiting-external', 'blocked', 'failed'].includes(node.status))
    ?? overviewNodes.find(node => ['pending', 'ready'].includes(node.status))
  const blockedNode = overviewNodes.find(node => node.status === 'blocked')
  const waitingNode = overviewNodes.find(node => ['waiting-human', 'waiting-external'].includes(node.status))
  return <section className="sa-ck-wf" aria-label={pt(t, 'ck.wf.title')} data-attention-section="workflow">
    <div className="sa-ck-manual-head sa-ck-wf-head">
      <span className="sa-ck-evidence-title">{pt(t, 'ck.wf.title')}</span>
      <Tag tone={outcome === 'passed' ? 'success' : outcome === 'failed' ? 'danger' : 'warning'}>{pt(t, `ck.wf.outcome.${outcome}`)}</Tag>
      {endpointLabel
        ? <Tag tone={wf.signatureProblem ? 'warning' : endpoint === 'deployed' || endpoint === 'merged' ? 'success' : 'info'}>
            {pt(t, 'ck.wf.endpoint.label', { endpoint: endpointLabel })}
          </Tag>
        : null}
    </div>
    {overviewNodes.length ? <div className="sa-ck-wf-overview" role="status">
      <span className="chip muted">{pt(t, 'ck.wf.overview.progress', { done: doneNodes, total: overviewNodes.length })}</span>
      {currentNode
        ? <span className="sa-hint">{pt(t, 'ck.wf.overview.current', {
          stage: wfStageText(t, currentNode.lifecycleStage ?? currentNode.id),
          node: wfRoleText(t, currentNode.taskRole ?? currentNode.kind),
          state: wfStateText(t, currentNode.status),
        })}</span>
        : <span className="sa-hint">{pt(t, 'ck.wf.overview.idle')}</span>}
      {blockedNode
        ? <span className="sa-ck-wf-overview-blocked">{pt(t, 'ck.wf.overview.blocked')}
          {codedText(t, blockedNode.summary ?? blockedNode.lastError?.reason ?? '', blockedNode.summaryI18n ?? blockedNode.lastError?.reasonI18n)}</span>
        : null}
      {waitingNode && !blockedNode
        ? <span className="sa-ck-wf-overview-needs">{pt(t, 'ck.wf.overview.action', {
          action: `${wfRoleText(t, waitingNode.taskRole ?? waitingNode.kind)} · ${wfStateText(t, waitingNode.status)}`,
        })}</span>
        : null}
    </div> : null}
    <div className="sa-ck-wf-contract">
      <div className="sa-ck-wf-fact" data-field="scope">
        <span className="sa-ck-wf-fact-label">{pt(t, 'ck.wf.range')}</span>
        <span className={`sa-ck-wf-fact-value${contract.confirmedAt ? '' : ' sa-hint'}`}>
          {contract.confirmedAt
            ? pt(t, 'ck.wf.range.confirmed', { revision: contract.revision ?? 1,
              env: contract.environment ?? goal.env ?? '—', at: contract.confirmedAt })
            : pt(t, 'ck.wf.range.never')}
        </span>
        <Button size="sm" variant="outline" disabled={busy || disabled || Boolean(contract.confirmedAt) || !confirmScope}
          onClick={() => open('scope')}>{pt(t, 'ck.wf.confirmScope')}</Button>
      </div>
      <div className="sa-ck-wf-fact" data-field="candidate">
        <span className="sa-ck-wf-fact-label">{pt(t, 'ck.wf.candidate')}</span>
        {contract.target
          ? <span className="sa-ck-wf-fact-value sa-mono">{pt(t, 'ck.wf.target', { target: contract.target,
            revision: contract.revision ?? 1 })}</span>
          : <span className="sa-ck-wf-fact-value sa-hint">{pt(t, 'ck.wf.noTarget')}</span>}
        {contract.specDrift ? <Tag tone="warning">{pt(t, 'ck.wf.drift')}</Tag> : null}
        {frozenCandidate && String(contract.target ?? '') !== frozenCandidate.commit
          ? <span className="sa-hint sa-ck-wf-frozen" data-field="frozen-candidate">
            {pt(t, 'ck.wf.frozenCandidate', { id: frozenCandidate.id || frozenCandidate.commit.slice(0, 12),
              sha: frozenCandidate.commit })}
            {frozenCandidate.ticketId
              ? ` · ${pt(t, 'ck.wf.frozenCandidateFrom', { ticket: frozenCandidate.ticketId })}` : ''}
          </span> : null}
        <Button size="sm" variant="outline" disabled={busy || disabled} onClick={() => open('confirm')}>{pt(t, 'ck.wf.confirm')}</Button>
        {frozenCandidate && contract.confirmedAt && String(contract.target ?? '') !== frozenCandidate.commit
          ? <Button size="sm" variant="outline" disabled={busy || disabled || !bindCandidate}
            onClick={() => open('bind')}>{pt(t, 'ck.wf.bindFrozen')}</Button> : null}
        <Button size="sm" variant="outline" disabled={busy || disabled || !importValidation}
          onClick={() => open('import')}>{pt(t, 'ck.wf.importValidation')}</Button>
        <span className="sa-hint sa-ck-wf-confirm-hint">{pt(t, 'ck.wf.confirmScopeHint')}</span>
      </div>
    </div>
    {execution && <details className="sa-ck-wf-summary">
      <summary>{pt(t, 'ck.wf.execution', {
        used: execution.tickets.used ?? '—', limit: execution.tickets.limit ?? '—',
        rounds: execution.rounds.used ?? '—', cap: execution.rounds.limit ?? '—', blocked: execution.blockers.length,
      })}</summary>
      <p>{pt(t, 'ck.wf.execution.delivery', {
        mr: execution.delivery.mr ?? '—', pipeline: execution.delivery.pipelineId ?? '—',
        job: execution.delivery.deployJobId ?? '—', commit: execution.delivery.commit ?? '—',
      })}</p>
      <p>{pt(t, 'ck.wf.execution.uat', {
        status: execution.uat.status ? wfStateText(t, execution.uat.status) : '—',
        records: execution.evidence.verificationRecords, invalidations: execution.recoveries.invalidations,
        nodes: execution.recoveries.repeatedNodes.join(', ') || '—',
      })}</p>
      <ol>{execution.timeline.map(item => <li key={item.nodeId}>
        {item.nodeId} · {wfStateText(t, item.status)} · {item.ticketId || '—'} · {item.updatedAt || '—'}
      </li>)}</ol>
    </details>}
    <RoundFacts rounds={wf.rounds} onAdjust={adjustRounds} disabled={busy || wf.status === 'completed' || stateOf(goal) === 'done'} />
    <IntegrationBlock wf={wf} busy={busy} disabled={disabled} verifyIntegration={verifyIntegration} createIntegration={createIntegration} />
    {(() => {
      const invalidations = Array.isArray(wf.invalidations) ? wf.invalidations : []
      const archive = Array.isArray(wf.staleArchive) ? wf.staleArchive : []
      const versionText = value => {
        if (!value || typeof value !== 'object') return '—'
        return [value.contractRevision !== undefined ? `r${value.contractRevision}` : '',
          value.target ? String(value.target) : '',
          value.planId ? String(value.planId) : '',
          value.planRevision !== undefined ? `p${value.planRevision}` : ''].filter(Boolean).join(' · ') || '—'
      }
      const first = invalidations[0]
      const affected = new Set(invalidations.map(fact => fact.taskId || fact.instanceId || fact.collaborationId || fact.goalId || fact.key)).size
      const kindKey = kind => kind === 'approval' ? 'ck.stale.archive.approval'
        : kind === 'response' ? 'ck.stale.archive.response'
          : kind === 'verification' ? 'ck.stale.archive.verification'
            : kind === 'plan-decision' ? 'ck.stale.archive.planDecision'
              : kind === 'message' ? 'ck.stale.archive.message'
                : kind === 'external-decision' ? 'ck.stale.archive.externalDecision' : kind
      const rows = archive.slice(0, showArchive ? archive.length : 3)
      return <>
        {invalidations.length ? <div className="sa-ck-wf-stale" role="status" aria-live="polite">
          <div className="sa-ck-manual-head">
            <Tag tone="quiet">{pt(t, 'ck.stale.summary.title')}</Tag>
            {first ? <span className="sa-hint sa-ck-wf-stale-versions">
              {pt(t, 'ck.stale.summary.fromTo', { from: versionText(first.from), to: versionText(first.to) })}
            </span> : null}
          </div>
          <span className="sa-hint">{pt(t, 'ck.stale.summary.affected', { count: affected })}</span>
          <span className="sa-hint">{pt(t, 'ck.stale.summary.reason')}</span>
          <ul className="sa-ck-wf-stale-list">
            {invalidations.map(fact => <li key={fact.key} className="sa-ck-wf-stale-item">
              <Tag tone="quiet">{pt(t, 'ck.stale.summary.status')}</Tag>
              <span className="sa-mono sa-ck-wrap">
                {pt(t, 'ck.stale.summary.item', { kind: String(fact.inputKind ?? ''), id: String(fact.taskId ?? fact.inputId ?? ''), reason: String(fact.reasonCode ?? '') })}
              </span>
              <span className="sa-hint">{pt(t, 'ck.stale.summary.fromTo', { from: versionText(fact.from), to: versionText(fact.to) })}</span>
            </li>)}
          </ul>
        </div> : null}
        {archive.length ? <details className="sa-ck-wf-archive sa-ck-fold" data-field="stale-archive">
          <summary>
            <span className="sa-ck-evidence-title">{pt(t, 'ck.stale.archive.title')}</span>
            <span className="sa-count">{archive.length}</span>
          </summary>
          <div className="sa-ck-fold-body">
            {archive.length > 3 ? <div className="sa-ck-manual-head">
              <Button size="sm" variant="outline" aria-expanded={showArchive}
                onClick={() => setShowArchive(value => !value)}>
                {showArchive ? pt(t, 'ck.stale.archive.hide') : pt(t, 'ck.stale.archive.show', { count: archive.length })}
              </Button>
            </div> : null}
            <table className="sa-ck-wf-archive-table">
              <thead><tr>
                <th scope="col">{pt(t, 'ck.stale.archive.target')}</th>
                <th scope="col">{pt(t, 'ck.stale.archive.version')}</th>
                <th scope="col">{pt(t, 'ck.stale.archive.kind')}</th>
                <th scope="col">{pt(t, 'ck.stale.archive.arrivedAt')}</th>
                <th scope="col">{pt(t, 'ck.stale.archive.source')}</th>
                <th scope="col">{pt(t, 'ck.stale.archive.reason')}</th>
              </tr></thead>
              <tbody>
                {rows.map(entry => <tr key={entry.id ?? `${entry.inputKind}:${entry.requestId ?? entry.messageId}`} data-stale-archived="true">
                  <td className="sa-mono sa-ck-wrap">{String(entry.target ?? '')}</td>
                  <td className="sa-mono sa-ck-wrap">{versionText(entry.version)}</td>
                  <td>{pt(t, kindKey(String(entry.inputKind ?? '')))}</td>
                  <td>{String(entry.arrivedAt ?? '')}</td>
                  <td className="sa-mono sa-ck-wrap">{String(entry.source ?? '')}</td>
                  <td className="sa-ck-wrap">
                    <span className="sa-hint">{pt(t, 'ck.stale.archive.note', { at: String(entry.arrivedAt ?? '—'), reason: String(entry.reasonCode ?? '') })}</span>
                  </td>
                </tr>)}
              </tbody>
            </table>
          </div>
        </details> : null}
      </>
    })()}
    {wf.signatureProblem ? <p className="sa-hint sa-info-warn" role="alert">
      {pt(t, 'ck.wf.signature.recover')} {wf.signatureProblem}
    </p> : null}
    {wf.sites && typeof wf.sites === 'object' ? (() => {
      const sites = wf.sites
      const items = Array.isArray(sites.items) ? sites.items.filter(item => item && typeof item === 'object') : []
      const unavailable = sites.available === false || Boolean(sites.readProblem)
      const hasUnknownSite = items.some(item => item.claim?.state === 'unknown' || item.state === 'unknown')
      if (!unavailable && !items.length) return null
      return <details className="sa-ck-wf-rows sa-wf-sites sa-ck-fold" data-state={unavailable ? 'unavailable' : 'occupied'}
        open={unavailable || hasUnknownSite ? true : undefined}>
        <summary>
          <span className="sa-ck-evidence-title">{pt(t, 'ck.wf.sites.title')}</span>
          {!unavailable && items.length ? <Tag tone={hasUnknownSite ? 'warning' : 'info'}>{items.length}</Tag> : null}
          {!unavailable && items.length ? <span className="sa-hint">{pt(t, 'ck.wf.sites.details', { count: items.length })}</span> : null}
        </summary>
        <div className="sa-ck-fold-body">
          <div className="sa-ck-manual-head">
            {typeof onRefresh === 'function' ? <Button size="sm" variant="ghost" disabled={busy || disabled}
              onClick={() => onRefresh()}>{pt(t, 'ck.wf.sites.refresh')}</Button> : null}
          </div>
          {unavailable
            ? <p className="sa-hint sa-info-warn" role="alert">{pt(t, 'ck.wf.sites.unavailable')}
              {sites.readProblem ? ` ${codedText(t, sites.readProblem, sites.readProblemI18n)}` : ''}</p>
            : <>
              <p className="sa-hint">{pt(t, 'ck.wf.sites.hint')}</p>
              <div className="sa-ck-table-wrap" role="region" aria-label={pt(t, 'ck.wf.sites.title')} tabIndex={0}>
                <table className="sa-ck-table sa-ck-sites-table">
                  <caption className="sa-sr-only">{pt(t, 'ck.wf.sites.title')}</caption>
                  <thead><tr>
                    <th scope="col">{pt(t, 'ck.wf.sites.col.path')}</th>
                    <th scope="col">{pt(t, 'ck.wf.sites.col.mode')}</th>
                    <th scope="col">{pt(t, 'ck.wf.sites.col.state')}</th>
                    <th scope="col">{pt(t, 'ck.wf.sites.col.ticket')}</th>
                    <th scope="col">{pt(t, 'ck.wf.sites.col.instance')}</th>
                    <th scope="col">{pt(t, 'ck.wf.sites.col.branch')}</th>
                    <th scope="col">{pt(t, 'ck.wf.sites.col.base')}</th>
                    <th scope="col">{pt(t, 'ck.wf.sites.col.queue')}</th>
                  </tr></thead>
                  <tbody>{items.map(item => {
                    const claim = item.claim && typeof item.claim === 'object' ? item.claim : null
                    const queue = Array.isArray(item.queue) ? item.queue.filter(entry => entry && typeof entry === 'object') : []
                    const mode = claim?.mode || item.mode
                    const state = claim?.state === 'unknown' || item.state === 'unknown' ? 'unknown'
                      : claim ? 'active' : 'idle'
                    return <tr key={item.key || item.path || item.repo} data-state={state}>
                      <td className="sa-mono sa-site-path">{String(item.path || claim?.path || '—')}</td>
                      <td>{pt(t, mode === 'readonly' ? 'ck.wf.sites.mode.readonly' : 'ck.wf.sites.mode.write')}</td>
                      <td>
                        {state === 'unknown'
                          ? <><Tag tone="warning">{pt(t, 'ck.wf.sites.state.unknown')}</Tag>
                            <span className="sa-hint sa-site-unknown">{pt(t, 'ck.wf.sites.unknownReason', { reason: claim?.reason || pt(t, 'ck.wf.sites.noReason') })}</span>
                            <span className="sa-hint sa-site-unknown">{pt(t, 'ck.wf.sites.retained')}</span>
                            {claim ? <Button size="sm" variant="outline" disabled={busy || disabled}
                              aria-label={pt(t, 'ck.wf.sites.reconcile.openLabel', { id: claim.claimId })}
                              onClick={() => openSiteReconcile(item, claim)}>{pt(t, 'ck.wf.sites.reconcile.open')}</Button> : null}</>
                          : <Tag tone={state === 'active' ? 'info' : 'quiet'}>{pt(t, state === 'active' ? 'ck.wf.sites.state.active' : 'ck.wf.sites.state.idle')}</Tag>}
                      </td>
                      <td className="sa-mono">{claim?.ticketId || '—'}</td>
                      <td className="sa-mono">{claim?.instanceId || '—'}</td>
                      <td className="sa-mono">{claim?.branch || '—'}</td>
                      <td className="sa-mono sa-site-base">{claim?.baseSha ? String(claim.baseSha).slice(0, 12) : '—'}</td>
                      <td>{queue.length
                        ? <><ol className="sa-site-queue">{queue.map(entry => <li key={entry.claimId || `${entry.ticketId}-${entry.position}`}>
                          <span className="sa-mono">{pt(t, 'ck.wf.sites.queuePosition', {
                            position: entry.position ?? queue.indexOf(entry) + 1,
                            ticket: entry.ticketId || '—', instance: entry.instanceId || '—',
                          })}</span>
                          {entry.branch ? <span className="sa-hint sa-mono"> · {entry.branch}</span> : null}
                        </li>)}</ol>
                          <span className="sa-hint">{pt(t, 'ck.wf.sites.queueResume')}</span></>
                        : <span className="sa-hint">{pt(t, 'ck.wf.sites.queueEmpty')}</span>}</td>
                    </tr>
                  })}</tbody>
                </table>
              </div>
            </>}
        </div>
      </details>
    })() : null}
    {reconcilable.length ? <div className="sa-ck-wf-rows sa-wf-program-reconcile">
      <div className="sa-ck-manual-head">
        <span className="sa-ck-evidence-title">{pt(t, 'ck.wf.reconcile.title')}</span>
        <Tag tone="warning">{reconcilable.length}</Tag>
      </div>
      <p className="sa-hint sa-info-warn">{pt(t, 'ck.wf.reconcile.hint')}</p>
      {reconcilable.map(item => <div key={item.id} className="sa-ck-manual-row" data-state={item.state}>
        <span className="sa-mono">{item.id}</span>
        <span className="sa-ck-manual-title">{slotNodeLabel(item)}</span>
        <Tag tone="warning">{pt(t, 'ck.wf.reconcile.unknown')}</Tag>
        <Button size="sm" variant="outline" disabled={busy || disabled}
          aria-label={pt(t, 'ck.wf.reconcile.openLabel', { id: item.id })}
          onClick={() => openReconcile(item)}>{pt(t, 'ck.wf.reconcile.open')}</Button>
      </div>)}
    </div> : null}
    {reconcilableRuns.length ? <div className="sa-ck-wf-rows sa-wf-run-reconcile">
      <div className="sa-ck-manual-head">
        <span className="sa-ck-evidence-title">{pt(t, 'ck.wf.runReconcile.title')}</span>
        <Tag tone="warning">{reconcilableRuns.length}</Tag>
      </div>
      <p className="sa-hint sa-info-warn">{pt(t, 'ck.wf.runReconcile.hint')}</p>
      {reconcilableRuns.map(item => <div key={item.id} className="sa-ck-manual-row"
        data-state={item.snapshot?.state ?? 'unknown'}>
        <span className="sa-mono">{item.id}</span>
        <span className="sa-ck-manual-title">{item.nodeLabel || slotNodeLabel(item)}</span>
        <span className="sa-hint sa-mono">{pt(t, 'ck.wf.runReconcile.ticket', { id: item.ticketId || '—' })}</span>
        <span className="sa-hint sa-mono">{pt(t, 'ck.wf.runReconcile.run', { id: item.runId || '—' })}</span>
        <span className="sa-hint">{codedText(t, item.reason ?? '', item.reasonI18n)}</span>
        {item.snapshot ? <span className="sa-hint sa-mono">{runSnapshotText(item.snapshot)}</span> : null}
        <Tag tone="warning">{pt(t, 'ck.wf.runReconcile.unknown')}</Tag>
        <Button size="sm" variant="outline" disabled={busy || disabled}
          aria-label={pt(t, 'ck.wf.runReconcile.openLabel', { id: item.id })}
          onClick={() => openRunReconcile(item)}>{pt(t, 'ck.wf.runReconcile.open')}</Button>
      </div>)}
    </div> : null}
    {Array.isArray(wf.nodes) && wf.nodes.length ? <div className="sa-ck-wf-rows">
      <div className="sa-ck-manual-head"><span className="sa-ck-evidence-title">{pt(t, 'ck.wf.nodes')}</span>
        <span className="sa-hint">{budgetText(wf.budget)}{wf.executionSummary?.ticketBreakdown ?
          ' · '+pt(t,'ck.wf.ticketBreakdown',wf.executionSummary.ticketBreakdown) : ''}</span></div>
      <div className="sa-ck-table-wrap" role="region" aria-label={pt(t, 'ck.wf.nodes')} tabIndex={0}>
        <table className="sa-ck-table sa-ck-node-table">
          <caption className="sa-sr-only">{pt(t, 'ck.wf.nodes')}</caption>
          <thead><tr>
            <th scope="col">{pt(t, 'ck.wf.nodes.col.stage')}</th>
            <th scope="col">{pt(t, 'ck.wf.nodes.col.role')}</th>
            <th scope="col">{pt(t, 'ck.wf.nodes.col.summary')}</th>
            <th scope="col">{pt(t, 'ck.wf.nodes.col.state')}</th>
            <th scope="col">{pt(t, 'ck.wf.nodes.col.source')}</th>
            <th scope="col">{pt(t, 'ck.wf.nodes.col.actions')}</th>
          </tr></thead>
          <tbody>{wf.nodes.map(node => {
            const linked = node.ticketId ? goalTickets(goal).find(ticket => ticket.id === node.ticketId) : null
            const failedClose = stateOf(goal) === 'stopped'
              || Boolean(linked && ['failed', 'ci-failed', 'deploy-failed'].includes(String(linked.state ?? '')))
            const nodeTone = node.status === 'succeeded' ? (failedClose ? 'danger' : 'success')
              : node.status === 'failed' || node.status === 'blocked' || failedClose ? 'danger'
                : node.status === 'waiting-human' || node.status === 'waiting-external' ? 'warning'
                : node.status === 'running' || node.status === 'dispatching' ? 'info' : 'quiet'
            const blockingNode = ['failed', 'blocked', 'waiting-human', 'waiting-external'].includes(node.status)
            const nodeText = node.summary
              ? codedText(t, node.summary, node.summaryI18n)
              : blockingNode && typeof node.lastError === 'string'
                ? node.lastError
                : blockingNode ? codedText(t, node.lastError?.reason, node.lastError?.reasonI18n) : ''
            const nodeBlock = node.block && typeof node.block === 'object' ? node.block : null
            const nodeActions = Array.isArray(nodeBlock?.actions) ? nodeBlock.actions.map(item => item?.id) : []
            const text = String(nodeText ?? '')
            const structured = parseStructuredReport(text)
            const displayText = structured ? structuredSummaryText(structured) : text
            const longSummary = displayText.length > 160
            const expanded = Boolean(expandedNodes[node.id])
            const summaryId = `sa-node-summary-${node.id}`
            const current = currentNode?.id === node.id
            return <React.Fragment key={node.id}>
            <tr className={`sa-ck-node-row${current ? ' is-highlighted' : ''}`} data-state={node.status}
              data-current={current ? 'true' : undefined}
              data-attention-id={`node:${node.id}`}>
              <td>{wfStageText(t, node.lifecycleStage ?? node.id)}</td>
              <td className="sa-ck-manual-title">{wfRoleText(t, node.taskRole) === '—' ? wfKindText(t, node.kind) || '—'
                : <>{wfRoleText(t, node.taskRole)}{node.kind ? <span className="sa-hint"> · {wfKindText(t, node.kind)}</span> : null}</>}</td>
              <td className="sa-ck-node-summary">
                {text ? (structured
                  ? <span>
                    {!expanded ? <span id={summaryId} className="sa-ck-node-summary-text">{longSummary
                      ? `${displayText.slice(0, 160)}…` : displayText}</span> : null}{' '}
                    {expanded && displayText ? <p className="sa-event-text">{displayText}</p> : null}
                    {expanded ? <StructuredReportView value={structured} raw={text} /> : null}
                    <button type="button" className="link-btn sa-ck-expand" aria-expanded={expanded}
                      aria-controls={summaryId}
                      onClick={() => setExpandedNodes(current => ({ ...current, [node.id]: !current[node.id] }))}>
                      {pt(t, expanded ? 'ck.wf.node.collapse' : 'ck.wf.node.expand')}
                    </button>
                  </span>
                  : longSummary
                  ? <span>
                    <span id={summaryId} className="sa-ck-node-summary-text">
                      {expanded ? displayText : `${displayText.slice(0, 160)}…`}
                    </span>{' '}
                    <button type="button" className="link-btn sa-ck-expand" aria-expanded={expanded}
                      aria-controls={summaryId}
                      onClick={() => setExpandedNodes(current => ({ ...current, [node.id]: !current[node.id] }))}>
                      {pt(t, expanded ? 'ck.wf.node.collapse' : 'ck.wf.node.expand')}
                    </button>
                  </span>
                  : <span className="sa-hint">{displayText}</span>) : '—'}
                {nodeBlock?.detail || nodeBlock?.detailI18n
                  ? <span className="sa-hint sa-ck-node-detail">{codedText(t, nodeBlock.detail ?? '', nodeBlock.detailI18n)}</span>
                  : null}
              </td>
              <td><Tag tone={nodeTone}>{wfStateText(t, node.status)}</Tag></td>
              <td className="sa-ck-node-source">
                {node.instanceId ? <span className="sa-hint">{[node.instanceId,node.roleId,node.backend].filter(Boolean).join(' · ')}</span>
                  : node.botId
                  ? <span className="sa-hint">{pt(t, 'ck.wf.node.bot', { bot: node.botId,
                    source: sourceText(t, node.selection?.source) })}</span>
                  : sourceText(t, node.selection?.source)
                  ? <span className="sa-hint">{sourceText(t, node.selection?.source)}</span>
                  : '—'}
              </td>
              <td><div className="sa-ck-row-actions">
                {node.ticketId ? <Button size="sm" variant="ghost" onClick={() => onOpenTicket(node.ticketId, node.runId)}>
                  {pt(t, 'ck.tickets.open', { id: node.ticketId })}</Button> : null}
                {nodeActions.includes('adjust-rounds') && typeof adjustRounds === 'function'
                  ? <Button size="sm" variant="outline" disabled={busy || disabled}
                    onClick={() => adjustRounds()}>{pt(t, 'ck.wf.node.adjustRounds')}</Button> : null}
                {nodeActions.includes('open-ledger')
                  ? <Button size="sm" variant="outline" disabled={busy || disabled}
                    onClick={goLedger}>{pt(t, 'ck.wf.node.openLedger')}</Button> : null}
                {['failed', 'blocked', 'waiting-human', 'waiting-external'].includes(node.status)
                  ? <Button size="sm" variant="ghost" disabled={busy || disabled || node.retryEligibility?.allowed === false
                    || ['sending', 'checking', 'unknown', 'pending'].includes(retryRequests[node.id]?.status)}
                    aria-describedby={node.retryEligibility ? `sa-retry-reason-${goal.id}-${node.id}` : undefined}
                    onClick={() => { void submitRetry(node) }}>{pt(t, 'ck.wf.node.retry')}</Button>
                  : null}
                {node.retryEligibility ? <span id={`sa-retry-reason-${goal.id}-${node.id}`} className="sa-hint sa-ck-retry-note">
                  {node.retryEligibility.allowed === false
                    ? codedText(t, node.retryEligibility.reason, node.retryEligibility.reasonI18n)
                    : node.retryEligibility.kind === 'verification' ? pt(t, 'ck.wf.node.verificationRetry') : null}
                </span> : null}
                {retryRequests[node.id]?.error ? <span className="sa-error sa-ck-retry-note" role="alert">{retryRequests[node.id].error}</span> : null}
                {['unknown', 'checking', 'pending'].includes(retryRequests[node.id]?.status)
                  ? <Button size="sm" variant="outline" disabled={retryRequests[node.id].status === 'checking'}
                    onClick={() => { void checkRetryReceipt(node) }}>{pt(t, 'ck.rounds.check')}</Button> : null}
                {retryRequests[node.id]?.status === 'pending' ? <Button size="sm" variant="outline" disabled={busy}
                  onClick={() => { void submitRetry(node) }}>{pt(t, 'ck.rounds.recover')}</Button> : null}
                {retryRequests[node.id]?.receipt ? <span className="sa-hint sa-ck-retry-note" role="status">
                  {pt(t, 'ck.wf.node.retrySaved', { id: retryRequests[node.id].receipt.id })}</span> : null}
                {!node.ticketId && !['failed', 'blocked', 'waiting-human', 'waiting-external'].includes(node.status) ? '—' : null}
              </div></td>
            </tr>
            {node.dispatchGuard && node.dispatchGuard.status !== 'allowed'
              ? <tr className="sa-ck-node-guard-row"><td colSpan={6}>
                <RoleGuardPanel guard={node.dispatchGuard}
                  target={{ targetType: 'workflow-node', goalId: goal.id, nodeId: node.id,
                    expectedRevision: node.roleGuardRevision ?? 0 }} onDone={() => onRefresh?.()} />
              </td></tr> : null}
            </React.Fragment>
          })}</tbody>
        </table>
      </div>
    </div> : null}
    {findings.length ? <div className="sa-ck-wf-rows">
      <div className="sa-ck-manual-head"><span className="sa-ck-evidence-title">{pt(t, 'ck.wf.findings')}</span>
        <span className="sa-hint">{pt(t, 'ck.wf.findings.counts', { open: Number(wf.findings?.counts?.open ?? 0),
          verified: Number(wf.findings?.counts?.verified ?? 0), total: Number(wf.findings?.counts?.total ?? findings.length) })}</span></div>
      {findings.map(finding => <div key={finding.id} className="sa-ck-manual-row" data-state={finding.state}>
        <span className="sa-mono">{finding.id}</span>
        <span className="sa-ck-manual-title">{wfFindingCategory(t, finding.category)}</span>
        <span className="sa-hint">{finding.summary}</span>
        {finding.resolutionProblem ? <span className="sa-hint sa-info-warn">
          {pt(t, 'ck.wf.finding.receiptMissing')} {finding.resolutionProblem}
        </span> : null}
        {(finding.acIds ?? []).length ? <span className="sa-hint sa-mono">{(finding.acIds ?? []).join(' ')}</span> : null}
        <Tag tone={finding.state === 'verified' ? 'success' : finding.state === 'fixed' ? 'info' : 'warning'}>
          {wfFindingState(t, finding.state)}
        </Tag>
        {finding.state === 'open' && finding.category !== 'code-defect'
          ? finding.digest && finding.target && finding.target === contract.target
            ? <Button size="sm" variant="ghost" disabled={busy || disabled}
              onClick={() => open('finding', undefined, finding.id)}>{pt(t, 'ck.wf.finding.resolve')}</Button>
            : <span className="sa-hint">{pt(t, 'ck.wf.finding.reobserve')}</span>
          : null}
      </div>)}
    </div> : null}
    <div className="sa-ck-wf-rows sa-ck-ac-ledger" ref={ledgerRef}>
      <div className="sa-ck-manual-head"><span className="sa-ck-evidence-title">{pt(t, 'ck.wf.acs')}</span>
        <span className="sa-hint">{acs.length}</span></div>
      <div className="sa-ck-table-wrap" role="region" aria-label={pt(t, 'ck.wf.acs')} tabIndex={0}>
        <table className="sa-ck-table sa-ck-ac-table">
          <caption className="sa-sr-only">{pt(t, 'ck.wf.acs')}</caption>
          <thead><tr>
            <th scope="col">{pt(t, 'ck.wf.acs.col.id')}</th>
            <th scope="col">{pt(t, 'ck.wf.acs.col.title')}</th>
            <th scope="col">{pt(t, 'ck.wf.acs.col.evidence')}</th>
            <th scope="col">{pt(t, 'ck.wf.acs.col.state')}</th>
            <th scope="col">{pt(t, 'ck.wf.acs.col.notes')}</th>
            <th scope="col">{pt(t, 'ck.wf.acs.col.actions')}</th>
          </tr></thead>
          <tbody>{acs.map(ac => {
            const highlighted = highlightAcId === ac.id
            return <tr key={ac.id} className={`sa-ck-manual-row sa-ck-ac-row${highlighted ? ' is-highlighted' : ''}`}
              data-state={ac.state} data-ac-id={ac.id} data-highlighted={highlighted ? 'true' : undefined} tabIndex={-1}>
              <td className="sa-mono">{ac.id}</td>
              <td className="sa-ck-manual-title">{ac.title || ''}</td>
              <td className="sa-hint">{ac.evidence || '—'}</td>
              <td><Tag tone={ac.excepted ? 'warning' : ac.state === 'passed' ? 'success' : ac.state === 'failed' ? 'danger' : 'quiet'}>
                {ac.excepted ? pt(t, 'ck.wf.exceptedTag') : wfStateText(t, ac.state)}
              </Tag></td>
              <td className="sa-ck-ac-notes">
                {ac.validity && ac.validity !== 'current'
                  ? <span className="sa-hint">{wfValidityText(t, ac.validity)}</span> : null}
                {ac.reason ? <span className="sa-hint sa-ck-wf-reason">{codedText(t, ac.reason, ac.reasonI18n)}</span> : null}
                {ac.evidenceRequest && typeof ac.evidenceRequest === 'object'
                  ? <div className="sa-ck-wf-evidence-request">
                    <span className="sa-hint">{pt(t, 'ck.evidence.latestLabel')}</span>
                    {typeof ac.evidenceRequest.note === 'string' && ac.evidenceRequest.note
                      ? <span>{ac.evidenceRequest.note}</span> : null}
                    {typeof ac.evidenceRequest.actor?.id === 'string' && ac.evidenceRequest.actor.id
                      ? <span className="sa-hint">{pt(t, 'ck.evidence.actor', { actor: ac.evidenceRequest.actor.id })}</span> : null}
                    {ac.evidenceRequest.at ? <When at={ac.evidenceRequest.at} /> : null}
                  </div> : null}
                {!ac.validity || ac.validity === 'current' ? (ac.reason || ac.evidenceRequest ? null : '—') : null}
              </td>
              <td><div className="sa-ck-row-actions">
                {ac.state !== 'passed' && !ac.excepted && typeof confirmAc === 'function'
                  ? <Button size="sm" variant="outline" disabled={busy || disabled || wf.status === 'completed'}
                    onClick={() => open('ac-confirm', ac.id)}>{pt(t, 'ck.wf.ac.confirmPass')}</Button> : null}
                {ac.reviewRun?.ticketId && ac.reviewRun?.runId
                  ? <Button size="sm" variant="ghost" onClick={() => onOpenTicket(ac.reviewRun.ticketId, ac.reviewRun.runId)}>
                    {pt(t, 'ck.wf.reviewRun')}</Button> : null}
                {ac.state === 'failed' && (!ac.validity || ac.validity === 'current') && !ac.excepted
                  ? <Button size="sm" variant="ghost" disabled={busy || disabled || !ac.failureDigest} onClick={() => open('exception', ac.id)}>{pt(t, 'ck.wf.exception')}</Button>
                  : null}
                {!ac.reviewRun?.ticketId && !(ac.state === 'failed' && (!ac.validity || ac.validity === 'current') && !ac.excepted)
                  && !(ac.state !== 'passed' && !ac.excepted && typeof confirmAc === 'function') ? '—' : null}
              </div></td>
            </tr>
          })}</tbody>
        </table>
      </div>
    </div>
    {replayNotice ? <p role="status" className="sa-hint">{replayNotice}</p> : null}
    {canAccept ? <Button size="sm" variant="outline" disabled={busy || disabled}
      onClick={() => open('accept')}>{pt(t, 'ck.wf.accept')}</Button> : null}
    <Modal open={Boolean(dialog)} onClose={() => { setDialog(undefined) }}
      title={pt(t, dialog?.kind === 'exception' ? 'ck.wf.exceptionTitle'
        : dialog?.kind === 'accept' ? 'ck.wf.accept' : dialog?.kind === 'finding' ? 'ck.wf.finding.title'
          : dialog?.kind === 'scope' ? 'ck.wf.confirmScopeTitle'
            : dialog?.kind === 'bind' ? 'ck.wf.bindTitle'
              : dialog?.kind === 'import' ? 'ck.wf.importTitle'
                : dialog?.kind === 'ac-confirm' ? 'ck.wf.ac.confirmTitle' : 'ck.wf.confirmTitle')}
      closeLabel={t('cancel')}
      footer={<>
        <Button variant="ghost" size="sm" onClick={() => { setDialog(undefined) }}>{pt(t, 'ck.wf.cancel')}</Button>
        <Button variant="primary" size="sm"
          disabled={busy || (['confirm', 'bind'].includes(dialog?.kind) ? !target.trim()
            : ['accept', 'finding', 'exception', 'import'].includes(dialog?.kind) ? !reason.trim() : false)}
          onClick={submit}>{pt(t, 'ck.wf.submit')}</Button>
      </>}>
      {dialog?.error ? <p className="sa-hint sa-info-warn" role="alert">{dialog.error}</p> : null}
      {staleConflict ? <div className="sa-ck-wf-stale-conflict" role="alert" tabIndex={-1} ref={staleAlertRef}>
        <Tag tone="danger">{pt(t, 'ck.stale.conflict.title')}</Tag>
        <p className="sa-hint">{staleConflict.message}</p>
        <p className="sa-hint">{pt(t, 'ck.stale.conflict.keep')}</p>
        <span className="sa-mono sa-ck-wrap">{contract.target ?? ''} · r{contract.revision ?? 1}</span>
        <Button size="sm" variant="outline" disabled={busy} onClick={() => {
          setDialog(entry => entry ? { ...entry, stale: false, expectedRevision: contract.revision, expectedTarget: contract.target } : entry)
          setStaleConflict(undefined)
        }}>{pt(t, 'ck.stale.conflict.retry')}</Button>
      </div> : null}
      {dialog?.kind === 'confirm'
        ? <>
          <p className="sa-hint">{pt(t, 'ck.wf.confirmHint')}</p>
          {frozenCandidate
            ? <p className="sa-hint" data-field="frozen-candidate-hint">{pt(t, 'ck.wf.confirmFrozenHint')}</p>
            : null}
          <Input value={target} aria-label={pt(t, 'ck.wf.targetLabel')} placeholder="abc1234"
            onChange={event => setTarget(event.target.value)} />
        </>
        : dialog?.kind === 'scope'
          ? <p className="sa-hint">{pt(t, 'ck.wf.confirmScopeHint')}</p>
          : dialog?.kind === 'bind'
            ? <>
              <p className="sa-hint">{pt(t, 'ck.wf.bindHint')}</p>
              <Input value={target} aria-label={pt(t, 'ck.wf.targetLabel')} placeholder="abc1234"
                onChange={event => setTarget(event.target.value)} />
            </>
            : dialog?.kind === 'import'
              ? <>
                <p className="sa-hint">{pt(t, 'ck.wf.importHint')}</p>
                <textarea className="sa-textarea sa-mono" rows={10} value={reason}
                  aria-label={pt(t, 'ck.wf.importInputLabel')}
                  onChange={event => setReason(event.target.value)} />
              </>
              : dialog?.kind === 'ac-confirm'
                ? <>
                  <p className="sa-hint">{pt(t, 'ck.wf.ac.confirmHint')}</p>
                  <p className="sa-hint sa-mono">{pt(t, 'ck.wf.target', {
                    target: dialog.expectedTarget, revision: dialog.expectedRevision })}</p>
                  <textarea className="sa-textarea" rows={4} value={reason}
                    aria-label={pt(t, 'ck.wf.ac.confirmHint')}
                    onChange={event => setReason(event.target.value)} />
                </>
        : <>
          <p className="sa-hint">{pt(t, dialog?.kind === 'accept' ? 'ck.wf.acceptHint' : dialog?.kind === 'finding' ? 'ck.wf.finding.hint' : 'ck.wf.exceptionHint')}</p>
          {dialog?.kind === 'accept' ? <p className="sa-hint sa-mono">{pt(t, 'ck.wf.target', {
            target: dialog.expectedTarget, revision: dialog.expectedRevision })}</p> : null}
          <textarea className="sa-textarea" rows={4} value={reason} aria-label={pt(t, dialog?.kind === 'accept' ? 'ck.wf.acceptNote' : 'ck.wf.reasonLabel')}
            onChange={event => setReason(event.target.value)} />
        </>}
    </Modal>
    <Modal open={Boolean(activeReconcile)} onClose={closeReconcile}
      title={pt(t, reconcileReceipt ? 'ck.wf.reconcile.receiptTitle' : 'ck.wf.reconcile.dialogTitle')}
      closeLabel={pt(t, 'ck.wf.reconcile.cancel')}
      footer={reconcileReceipt
        ? <Button variant="primary" size="sm" onClick={closeReconcile}>{pt(t, 'ck.wf.reconcile.close')}</Button>
        : <>
          <Button variant="ghost" size="sm" disabled={activeReconcile?.submitting} onClick={closeReconcile}>{pt(t, 'ck.wf.reconcile.cancel')}</Button>
          <Button variant="primary" size="sm"
            disabled={Boolean(activeReconcile?.submitting || busy || disabled || !reconcileReasonText || reconcileTooLong)}
            onClick={() => { void submitReconcile() }}>
            {pt(t, activeReconcile?.submitting ? 'ck.wf.reconcile.submitting' : 'ck.wf.reconcile.confirm')}
          </Button>
        </>}>
      {activeReconcile && reconcileReceipt
        ? <div role="status" className="sa-ac-receipt">
          <p className="sa-hint">{pt(t, 'ck.wf.reconcile.receiptHint')}</p>
          <dl className="sa-ac-review-facts">
            <dt>{pt(t, 'ck.wf.reconcile.receiptRecord')}</dt><dd className="sa-mono">{reconcileReceipt.recordId || '—'}</dd>
            <dt>{pt(t, 'ck.wf.reconcile.receiptSlot')}</dt><dd className="sa-mono">{reconcileReceipt.slotId || activeReconcile.slotId}</dd>
            <dt>{pt(t, 'ck.wf.reconcile.receiptOutcome')}</dt>
            <dd>{pt(t, reconcileReceipt.outcome === 'consumed'
              ? 'ck.wf.reconcile.outcome.consumed' : 'ck.wf.reconcile.outcome.released')}</dd>
            <dt>{pt(t, 'ck.wf.reconcile.receiptAt')}</dt><dd>{reconcileReceipt.at ? <When at={reconcileReceipt.at} /> : '—'}</dd>
          </dl>
          {reconcileReceipt.replayed ? <p className="sa-hint">{pt(t, 'ck.wf.reconcile.replayed')}</p> : null}
        </div>
        : activeReconcile ? <>
          <p className="sa-hint">{pt(t, 'ck.wf.reconcile.confirmHint')}</p>
          <dl className="sa-ac-review-facts">
            <dt>{pt(t, 'ck.wf.reconcile.version')}</dt>
            <dd className="sa-mono">{activeReconcile.expectedTarget
              ? pt(t, 'ck.wf.target', { target: activeReconcile.expectedTarget, revision: activeReconcile.expectedRevision ?? '—' })
              : pt(t, 'ck.wf.noTarget')}</dd>
            <dt>{pt(t, 'ck.wf.reconcile.selected')}</dt><dd className="sa-mono">{activeReconcile.slotId}</dd>
            <dt>{pt(t, 'ck.wf.reconcile.node')}</dt><dd>{slotNodeLabel(activeReconcile)}</dd>
          </dl>
          <label className="sa-field">
            <span className="sa-field-head">{pt(t, 'ck.wf.reconcile.outcomeLabel')}</span>
            <Select value={activeReconcile.outcome}
              label={pt(t, 'ck.wf.reconcile.outcomeLabel')}
              disabled={activeReconcile.submitting}
              options={[
                { value: 'released', label: pt(t, 'ck.wf.reconcile.outcome.releasedOption') },
                { value: 'consumed', label: pt(t, 'ck.wf.reconcile.outcome.consumedOption') },
              ]}
              onChange={value => setReconcile(entry => entry && entry.requestId === activeReconcile.requestId
                ? { ...entry, outcome: value } : entry)} />
          </label>
          <p className="sa-hint">{pt(t, 'ck.wf.reconcile.outcomeHint')}</p>
          <label className="sa-field">
            <span className="sa-field-head">{pt(t, 'ck.wf.reconcile.reasonLabel')}</span>
            <textarea className="sa-textarea" rows={4} maxLength={500} value={activeReconcile.reason}
              disabled={activeReconcile.submitting}
              aria-label={pt(t, 'ck.wf.reconcile.reasonLabel')}
              placeholder={pt(t, 'ck.wf.reconcile.reasonPlaceholder')}
              onChange={event => setReconcile(entry => entry && entry.requestId === activeReconcile.requestId
                ? { ...entry, reason: event.target.value } : entry)} />
          </label>
          <p className="sa-hint">{pt(t, 'ck.wf.reconcile.reasonHint')}</p>
          {reconcileTooLong ? <p className="sa-hint sa-info-warn" role="alert">{pt(t, 'ck.wf.reconcile.tooLong')}</p> : null}
          {activeReconcile.error ? <p className="sa-hint sa-info-warn" role="alert">{activeReconcile.error}</p> : null}
        </> : null}
    </Modal>
    <Modal open={Boolean(activeRunReconcile)} onClose={closeRunReconcile}
      title={pt(t, runReceipt ? 'ck.wf.runReconcile.receiptTitle' : 'ck.wf.runReconcile.dialogTitle')}
      closeLabel={pt(t, 'ck.wf.runReconcile.cancel')}
      footer={runReceipt
        ? <Button variant="primary" size="sm" onClick={closeRunReconcile}>{pt(t, 'ck.wf.runReconcile.close')}</Button>
        : <>
          <Button variant="ghost" size="sm" disabled={activeRunReconcile?.submitting}
            onClick={closeRunReconcile}>{pt(t, 'ck.wf.runReconcile.cancel')}</Button>
          <Button variant="primary" size="sm"
            disabled={Boolean(activeRunReconcile?.submitting || busy || disabled || !runNoteText || runNoteTooLong)}
            onClick={() => { void submitRunReconcile() }}>
            {pt(t, activeRunReconcile?.submitting ? 'ck.wf.runReconcile.submitting' : 'ck.wf.runReconcile.confirm')}
          </Button>
        </>}>
      {activeRunReconcile && runReceipt
        ? <div role="status" className="sa-ac-receipt">
          <p className="sa-hint">{pt(t, 'ck.wf.runReconcile.receiptHint')}</p>
          <dl className="sa-ac-review-facts">
            <dt>{pt(t, 'ck.wf.runReconcile.receiptRecord')}</dt><dd className="sa-mono">{runReceipt.recordId || '—'}</dd>
            <dt>{pt(t, 'ck.wf.runReconcile.receiptSlot')}</dt><dd className="sa-mono">{runReceipt.slotId || activeRunReconcile.slotId}</dd>
            <dt>{pt(t, 'ck.wf.runReconcile.receiptOutcome')}</dt>
            <dd>{pt(t, runReceipt.outcome === 'consumed'
              ? 'ck.wf.runReconcile.outcome.consumed' : 'ck.wf.runReconcile.outcome.released')}</dd>
            <dt>{pt(t, 'ck.wf.runReconcile.receiptAt')}</dt><dd>{runReceipt.at ? <When at={runReceipt.at} /> : '—'}</dd>
          </dl>
          {runReceipt.replayed ? <p className="sa-hint">{pt(t, 'ck.wf.runReconcile.replayed')}</p> : null}
        </div>
        : activeRunReconcile ? <>
          <p className="sa-hint">{pt(t, 'ck.wf.runReconcile.confirmHint')}</p>
          <dl className="sa-ac-review-facts">
            <dt>{pt(t, 'ck.wf.runReconcile.version')}</dt>
            <dd className="sa-mono">{activeRunReconcile.expectedTarget
              ? pt(t, 'ck.wf.target', { target: activeRunReconcile.expectedTarget, revision: activeRunReconcile.expectedRevision ?? '—' })
              : pt(t, 'ck.wf.noTarget')}</dd>
            <dt>{pt(t, 'ck.wf.runReconcile.selected')}</dt><dd className="sa-mono">{activeRunReconcile.slotId}</dd>
            <dt>{pt(t, 'ck.wf.runReconcile.node')}</dt>
            <dd>{activeRunReconcile.nodeLabel || slotNodeLabel(activeRunReconcile)}</dd>
            <dt>{pt(t, 'ck.wf.runReconcile.ticket', { id: '' })}</dt>
            <dd className="sa-mono">{activeRunReconcile.ticketId || '—'}</dd>
            <dt>{pt(t, 'ck.wf.runReconcile.run', { id: '' })}</dt>
            <dd className="sa-mono">{activeRunReconcile.runId || '—'}</dd>
            {activeRunReconcile.runReason ? <>
              <dt>{pt(t, 'ck.wf.runReconcile.reasonLabelWait')}</dt>
              <dd>{codedText(t, activeRunReconcile.runReason, activeRunReconcile.reasonI18n)}</dd>
            </> : null}
            {activeRunReconcile.snapshot ? <>
              <dt>{pt(t, 'ck.wf.runReconcile.snapshot')}</dt>
              <dd className="sa-mono">{runSnapshotText(activeRunReconcile.snapshot)}</dd>
            </> : null}
          </dl>
          <label className="sa-field">
            <span className="sa-field-head">{pt(t, 'ck.wf.runReconcile.outcomeLabel')}</span>
            <Select value={activeRunReconcile.outcome}
              label={pt(t, 'ck.wf.runReconcile.outcomeLabel')}
              disabled={activeRunReconcile.submitting}
              options={[
                { value: 'released', label: pt(t, 'ck.wf.runReconcile.outcome.releasedOption') },
                { value: 'consumed', label: pt(t, 'ck.wf.runReconcile.outcome.consumedOption') },
              ]}
              onChange={value => setRunReconcile(entry => entry && entry.requestId === activeRunReconcile.requestId
                ? { ...entry, outcome: value } : entry)} />
          </label>
          <p className="sa-hint">{pt(t, 'ck.wf.runReconcile.outcomeHint')}</p>
          <label className="sa-field">
            <span className="sa-field-head">{pt(t, 'ck.wf.runReconcile.noteLabel')}</span>
            <textarea className="sa-textarea" rows={4} maxLength={500} value={activeRunReconcile.note}
              disabled={activeRunReconcile.submitting}
              aria-label={pt(t, 'ck.wf.runReconcile.noteLabel')}
              placeholder={pt(t, 'ck.wf.runReconcile.notePlaceholder')}
              onChange={event => setRunReconcile(entry => entry && entry.requestId === activeRunReconcile.requestId
                ? { ...entry, note: event.target.value } : entry)} />
          </label>
          <p className="sa-hint">{pt(t, 'ck.wf.runReconcile.noteHint')}</p>
          {runNoteTooLong ? <p className="sa-hint sa-info-warn" role="alert">{pt(t, 'ck.wf.runReconcile.tooLong')}</p> : null}
          {activeRunReconcile.error ? <p className="sa-hint sa-info-warn" role="alert">{activeRunReconcile.error}</p> : null}
        </> : null}
    </Modal>
    <Modal open={Boolean(activeSiteReconcile)} onClose={closeSiteReconcile}
      title={pt(t, siteReceipt ? 'ck.wf.sites.reconcile.receiptTitle' : 'ck.wf.sites.reconcile.dialogTitle')}
      closeLabel={pt(t, 'ck.wf.sites.reconcile.cancel')}
      footer={siteReceipt
        ? <Button variant="primary" size="sm" onClick={closeSiteReconcile}>{pt(t, 'ck.wf.sites.reconcile.close')}</Button>
        : <>
          <Button variant="ghost" size="sm" disabled={activeSiteReconcile?.submitting}
            onClick={closeSiteReconcile}>{pt(t, 'ck.wf.sites.reconcile.cancel')}</Button>
          <Button variant="primary" size="sm"
            disabled={Boolean(activeSiteReconcile?.submitting || busy || disabled || !siteNoteText || siteNoteTooLong)}
            onClick={() => { void submitSiteReconcile() }}>
            {pt(t, activeSiteReconcile?.submitting ? 'ck.wf.sites.reconcile.submitting' : 'ck.wf.sites.reconcile.confirm')}
          </Button>
        </>}>
      {activeSiteReconcile && siteReceipt
        ? <div role="status" className="sa-ac-receipt">
          <p className="sa-hint">{pt(t, 'ck.wf.sites.reconcile.receiptHint')}</p>
          <dl className="sa-ac-review-facts">
            <dt>{pt(t, 'ck.wf.sites.reconcile.receiptRecord')}</dt><dd className="sa-mono">{siteReceipt.recordId || '—'}</dd>
            <dt>{pt(t, 'ck.wf.sites.reconcile.receiptClaim')}</dt><dd className="sa-mono">{siteReceipt.claimId || activeSiteReconcile.claimId}</dd>
            <dt>{pt(t, 'ck.wf.sites.reconcile.receiptOutcome')}</dt>
            <dd>{pt(t, siteReceipt.outcome === 'consumed'
              ? 'ck.wf.sites.reconcile.outcome.consumed' : 'ck.wf.sites.reconcile.outcome.released')}</dd>
            <dt>{pt(t, 'ck.wf.sites.reconcile.receiptAt')}</dt><dd>{siteReceipt.at ? <When at={siteReceipt.at} /> : '—'}</dd>
          </dl>
          {siteReceipt.replayed ? <p className="sa-hint">{pt(t, 'ck.wf.sites.reconcile.replayed')}</p> : null}
        </div>
        : activeSiteReconcile ? <>
          <p className="sa-hint">{pt(t, 'ck.wf.sites.reconcile.confirmHint')}</p>
          <dl className="sa-ac-review-facts">
            <dt>{pt(t, 'ck.wf.sites.reconcile.selected')}</dt><dd className="sa-mono sa-site-path">{activeSiteReconcile.path || '—'}</dd>
            <dt>{pt(t, 'ck.wf.sites.reconcile.claim')}</dt><dd className="sa-mono">{activeSiteReconcile.claimId}</dd>
            <dt>{pt(t, 'ck.wf.sites.reconcile.ticket')}</dt>
            <dd className="sa-mono">{activeSiteReconcile.ticketId || '—'} · {activeSiteReconcile.instanceId || '—'}</dd>
            <dt>{pt(t, 'ck.wf.sites.reconcile.branchBase')}</dt>
            <dd className="sa-mono">{activeSiteReconcile.branch || '—'} · {activeSiteReconcile.baseSha || '—'}</dd>
            <dt>{pt(t, 'ck.wf.sites.reconcile.reason')}</dt>
            <dd>{activeSiteReconcile.siteReason || pt(t, 'ck.wf.sites.noReason')}</dd>
          </dl>
          <label className="sa-field">
            <span className="sa-field-head">{pt(t, 'ck.wf.sites.reconcile.outcomeLabel')}</span>
            <Select value={activeSiteReconcile.outcome}
              label={pt(t, 'ck.wf.sites.reconcile.outcomeLabel')}
              disabled={activeSiteReconcile.submitting}
              options={[
                { value: 'released', label: pt(t, 'ck.wf.sites.reconcile.outcome.releasedOption') },
                { value: 'consumed', label: pt(t, 'ck.wf.sites.reconcile.outcome.consumedOption') },
              ]}
              onChange={value => setSiteReconcile(entry => entry && entry.requestId === activeSiteReconcile.requestId
                ? { ...entry, outcome: value } : entry)} />
          </label>
          <p className="sa-hint">{pt(t, 'ck.wf.sites.reconcile.outcomeHint')}</p>
          <label className="sa-field">
            <span className="sa-field-head">{pt(t, 'ck.wf.sites.reconcile.noteLabel')}</span>
            <textarea className="sa-textarea" rows={4} maxLength={500} value={activeSiteReconcile.note}
              disabled={activeSiteReconcile.submitting}
              aria-label={pt(t, 'ck.wf.sites.reconcile.noteLabel')}
              placeholder={pt(t, 'ck.wf.sites.reconcile.notePlaceholder')}
              onChange={event => setSiteReconcile(entry => entry && entry.requestId === activeSiteReconcile.requestId
                ? { ...entry, note: event.target.value } : entry)} />
          </label>
          <p className="sa-hint">{pt(t, 'ck.wf.sites.reconcile.noteHint')}</p>
          {siteNoteTooLong ? <p className="sa-hint sa-info-warn" role="alert">{pt(t, 'ck.wf.sites.reconcile.tooLong')}</p> : null}
          {activeSiteReconcile.error ? <p className="sa-hint sa-info-warn" role="alert">{activeSiteReconcile.error}</p> : null}
        </> : null}
    </Modal>
  </section>
}

/** Prototype's evidence bar: one segment per evidence type, a legend on the same line, the human queue underneath. */
function EvidenceBlock({ goal, confirm, requestEvidence, refresh, busy, disabled }) {
  const { t } = usePanel()
  const progress = progressOf(goal)
  if (progress.readProblem) return <section className="sa-ck-evidence evidence" aria-label={pt(t, 'ck.progress.title')} data-attention-section="evidence">
    <p className="sa-hint sa-info-warn">{pt(t, 'ck.progress.unavailable')}</p>
  </section>
  const passed = Number(progress.passed ?? 0), total = Number(progress.total ?? 0)
  const rows = TYPE_ROWS.map(row => ({ row, pair: pairOf(progress.byType, row.aliases) })).filter(item => item.pair)
  return <section className="sa-ck-evidence evidence" aria-label={pt(t, 'ck.progress.title')} data-attention-section="evidence">
    <div className="sa-ck-evidence-head evidence-head">
      <span className="sa-ck-evidence-title evidence-title">{pt(t, 'ck.progress.title')}</span>
      <span className="sa-ck-evidence-legend ev-legend">
        {rows.map(({ row, pair }) => {
          const [p, all] = pair
          return <span key={row.key} className="sa-ck-type" data-done={all > 0 && p >= all ? 'true' : undefined}>
            <i className={row.key} aria-hidden="true" />
            <span className="sa-ck-type-label">{pt(t, `ck.progress.type.${row.key}`)}</span>
            <span className="sa-ck-type-count">{p}/{all}</span>
          </span>
        })}
      </span>
    </div>
    <div className="sa-ck-evidence-bar ev-bar" aria-hidden="true">
      {rows.map(({ row, pair }) => {
        const [p, all] = pair
        const pct = all > 0 ? Math.min(100, Math.round(p / all * 100)) : 0
        return <span key={row.key} className="sa-ck-seg ev-seg" data-type={row.key} style={{ flexGrow: Math.max(all, 1) }}>
          <span className="sa-ck-seg-fill" data-done={all > 0 && p >= all ? 'true' : undefined} data-empty={all === 0 ? 'true' : undefined}
            style={{ width: `${pct}%` }} />
        </span>
      })}
    </div>
    <ManualBlock goal={goal} confirm={confirm} requestEvidence={requestEvidence} refresh={refresh} busy={busy} disabled={disabled} />
  </section>
}

const CONDITION_STATES = { met: 'done', waiting: 'ongoing', unmet: 'warning', unknown: 'idle' }

function ConditionsBlock({ goal, onOpenAc, onOpenTicket }) {
  const { t } = usePanel()
  // §13.2: `progress.conditions` is the backend's verdict (labels included); `doneWhen` is the goal's own contract.
  // The projection is authoritative when it speaks, otherwise the sheet still shows the contract it will be judged by.
  const projected = Array.isArray(goal?.progress?.conditions) ? goal.progress.conditions.filter(Boolean) : []
  const raw = Array.isArray(goal?.doneWhen) ? goal.doneWhen : Array.isArray(goal?.conditions) ? goal.conditions : []
  const byId = new Map(raw.map(condition => [String(condition?.id ?? condition?.label ?? ''), condition]))
  const rows = dedupeConditionRows(projected.length ? projected : raw)
  const toneOf = state => ({ met: 'success', waiting: 'info', unmet: 'warn', unknown: 'muted' }[state] ?? 'muted')
  const evidenceText = item => item.label || item.type || item.acId || item.ticket || pt(t, 'ck.package.other')
  const renderEvidenceItem = (item, index) => {
    const label = evidenceText(item)
    const href = safeHttpUrl(item.href)
    const internal = typeof item.href === 'string' && item.href.startsWith('/superagent')
    const key = `${item.acId}|${item.type}|${item.ticket}|${item.href}|${index}`
    if (href) {
      return <ExternalLink key={key} href={href}>{label}</ExternalLink>
    }
    if (internal) {
      return <span key={key} className="sa-ck-evidence-item">
        {item.ticket && !item.manual
          ? <button type="button" className="link-btn" title={item.text || label}
            onClick={() => { onOpenTicket?.(item.ticket) }}>{label}</button>
          : item.acId
            ? <button type="button" className="link-btn" title={item.text || label}
              onClick={() => { onOpenAc?.(item.acId) }}>{label}</button>
            : <span>{label}</span>}
        {item.ticket && item.acId && !item.manual
          ? <button type="button" className="link-btn sa-ck-evidence-ac"
            aria-label={pt(t, 'ck.package.openAc', { ac: item.acId })}
            onClick={() => { onOpenAc?.(item.acId) }}>{item.acId}</button> : null}
      </span>
    }
    if (item.acId) {
      return <button key={key} type="button" className="link-btn" title={item.text || label}
        onClick={() => { onOpenAc?.(item.acId) }}>{label}</button>
    }
    return <span key={key} className="sa-hint" title={item.text || label}>{label}</span>
  }
  return <section className="sa-ck-conditions" aria-labelledby="sa-ck-conditions-title">
    <div className="sa-ck-conditions-head">
      <h3 id="sa-ck-conditions-title" className="sa-ck-evidence-title">{pt(t, 'ck.conditions.title')}</h3>
      <Tag tone="quiet">{pt(t, 'ck.conditions.readonly')}</Tag>
      <span className="sa-hint">{pt(t, 'ck.conditions.hint')}</span>
    </div>
    <div className="conditions">
    {rows.length ? rows.map(condition => {
      const id = String(condition?.id ?? condition?.label ?? '')
      const contract = byId.get(id) ?? {}
      // The projection decides the verdict; the goal's own contract only fills a label or detail it did not repeat.
      const state = String(condition?.state ?? contract.state ?? 'waiting')
      const detail = condition?.detail ?? contract.detail
      const label = condition?.label ?? contract.label ?? id
      const evidence = Array.isArray(condition?.evidence) ? condition.evidence : Array.isArray(contract.evidence) ? contract.evidence : []
      const groups = evidenceTypeGroups(evidence)
      const tone = toneOf(state)
      const fullEvidence = groups.map(group => `${group.type || pt(t, 'ck.package.other')} × ${group.items.length}: ${group.items.map(evidenceText).join('、')}`).join('\n')
      return <div key={id} className={`sa-ck-condition sa-ck-condition-${tone}`} data-state={state}>
        <span className={`sa-ck-condition-icon ${tone}`}><StatusIcon state={CONDITION_STATES[state] ?? 'idle'} size={14} /></span>
        <div className="sa-ck-condition-main">
          <div className="sa-ck-condition-top">
            <span className="sa-ck-condition-label">{label}</span>
            <span className="sa-ck-condition-value">{state === 'unknown' ? pt(t, 'ck.progress.acUnknown') : pt(t, `ck.condition.${state}`)}</span>
          </div>
          <span className="sa-ck-condition-detail">{detail ?? ''}</span>
        </div>
        <div className="sa-ck-condition-evidence">
          {groups.map(group => <div key={group.type || '__other__'} className="sa-ck-evidence-group evidence-group">
            <span className="sa-ck-evidence-head evidence-group-head">
              <span className="chip muted sa-ck-evidence-chip" title={fullEvidence}
                aria-label={`${group.type || pt(t, 'ck.package.other')} × ${group.items.length} ${group.items.map(evidenceText).join('、')}`}>
                {group.type || pt(t, 'ck.package.other')} × {group.items.length}
              </span>
            </span>
            <span className="sa-ck-evidence-items">
              {group.items.slice(0, 3).map((item, index) => renderEvidenceItem(item, index))}
              {group.items.length > 3
                ? <details className="sa-ck-evidence-more">
                  <summary>{pt(t, 'ck.conditions.moreEvidence', { count: group.items.length - 3 })}</summary>
                  <span className="sa-ck-evidence-items">
                    {group.items.slice(3).map((item, index) => renderEvidenceItem(item, index + 3))}
                  </span>
                </details>
                : null}
            </span>
          </div>)}
        </div>
      </div>
    }) : <p className="sa-hint">{pt(t, 'ck.conditions.empty')}</p>}
    </div>
  </section>
}

function ticketsOf(goal) {
  const raw = Array.isArray(goal?.issues) ? goal.issues
    : Array.isArray(goal?.tickets) ? goal.tickets
      : Array.isArray(goal?.roundTickets) ? goal.roundTickets : []
  return raw.flatMap(item => {
    if (!item) return []
    const ticket = item.ticket && typeof item.ticket === 'object' ? item.ticket : item
    const id = typeof item.ticket === 'string' ? item.ticket : ticket.id ?? item.id ?? item.fingerprint
    if (!id) return []
    return [{ id, state: ticket.state ?? item.state ?? '', title: ticket.title ?? item.title ?? item.fingerprint ?? id,
      bot: ticket.bot ?? item.bot, updatedAt: ticket.updatedAt ?? item.updatedAt ?? item.at, acIds: item.acIds ?? ticket.acIds }]
  })
}

/** §13.1: the goal carries `issues` (现象) — each one a fingerprint the round found, the ACs it touches, and the ticket
 *  that carries it. The rail counts them; this is where a person can finally read them and jump to the ticket. */
function IssuesBlock({ goal, onOpen }) {
  const { t } = usePanel()
  const issues = Array.isArray(goal?.issues) ? goal.issues.filter(Boolean) : []
  if (!issues.length) return null
  return <Section title={pt(t, 'ck.issuesTitle')} count={issues.length}>
    <div className="sa-ck-issues">
      {issues.map((issue, index) => {
        const ticket = typeof issue.ticket === 'string' ? issue.ticket : issue.ticket?.id
        const acIds = Array.isArray(issue.acIds) ? issue.acIds : []
        return <div key={issue.fingerprint ?? index} className="sa-ck-issue">
          <span className="sa-mono">{issue.fingerprint ?? ticket ?? '—'}</span>
          {acIds.length ? <span className="sa-ck-issue-acs">{acIds.map(id => <span key={id} className="chip outline sa-mono">{id}</span>)}</span> : null}
          {issue.state ? <span className="chip muted">{String(issue.state)}</span> : null}
          {ticket
            ? <button type="button" className="sa-ck-issue-link issue-link" onClick={() => onOpen(ticket)}>{ticket}</button>
            : null}
        </div>
      })}
    </div>
  </Section>
}

function TicketsBlock({ goal, queue, onOpen }) {
  const { t } = usePanel()
  const tickets = phaseLaneTickets(goal, queue)
  return <Section title={pt(t, 'ck.tickets.title')} count={tickets.length || undefined}>
    {tickets.length ? <div className="sa-ck-tickets">{tickets.map(ticket => <TicketCard key={ticket.id} ticket={ticket} goalId={goal.id} onOpen={onOpen} />)}</div>
      : <p className="sa-hint">{pt(t, 'ck.tickets.empty')}</p>}
  </Section>
}

/** Prototype's scope bar: which spec the goal is judged by, and how many ACs it holds. */
function SpecBar({ goal }) {
  const { t } = usePanel()
  const spec = goal?.specs ?? {}
  if (spec.state !== 'ok' || !spec.path) return null
  const gaps = Array.isArray(spec.gaps) ? spec.gaps.filter(Boolean) : []
  return <React.Fragment>
    <div className="sa-ck-spec scope-bar">
      <span className="scope-item">
      <span className="sa-ck-spec-kind">{pt(t, 'ck.spec.kind')}</span>
      <span className="sa-mono">{spec.path}</span>
      {spec.acCount ? <span className="sa-hint">{pt(t, 'ck.spec.acs', { count: spec.acCount })}</span>
        : spec.goalLocal ? <span className="sa-hint">{pt(t, 'ck.spec.goalLocalPending')}</span> : null}
      {/* §13.2: the projection carries the table's digest, so the bar can say which revision this goal is judged by. */}
      {spec.digest ? <span className="chip muted sa-mono" title={spec.digest}>
        {pt(t, 'ck.spec.version', { version: String(spec.digest).slice(0, 7) })}</span> : null}
      {/* §12「范围确认后不自动扩张」: the spec table may be wider than the range this goal was opened against. */}
      {spec.scopeAcCount && spec.scopeAcCount !== spec.acCount
        ? <span className="chip muted">{pt(t, 'ck.spec.frozen', { count: spec.scopeAcCount })}</span> : null}
      {gaps.length ? <span className="chip warn">{pt(t, 'ck.spec.gaps', { count: gaps.length })}</span> : null}
      </span>
    </div>
    {/* §5.2: a range that resolved to nothing has to say so — otherwise the sheet shows 0/0 as if there were no work. */}
    {gaps.length ? <div className="warn-box sa-ck-spec-gaps">{gaps.map((item, index) => <div key={index} className="warn-item">
      <Icon name="alert" size={14} /><span>{typeof item === 'string' ? item : item?.message ?? JSON.stringify(item)}</span>
    </div>)}</div> : null}
  </React.Fragment>
}

/** Prototype's collaboration strip: the Bots this goal hands work to. */
function CollabStrip({ goal, queue, onOpenMembers }) {
  const { t } = usePanel()
  const tickets = phaseLaneTickets(goal, queue)
  const participants = goalMembers(goal, tickets)
  if (!participants.length) return null
  const round = roundOf(goal), max = maxRoundsOf(goal)
  // §13.9: the prototype's chain says what each node is holding right now, not just its name. Counts come from the
  // tickets this goal already shows (queue + goal), so the strip and the lanes can never disagree.
  return <div className="sa-ck-collab collab">
    <div className="collab-head">
      <span className="sa-ck-collab-title collab-title">{pt(t, 'ck.collab.title')}</span>
      {max ? <span className="collab-sub">{roundTextOf(t, goal)}</span> : null}
    </div>
    <div className="sa-ck-collab-nodes collab-flow">
      {participants.map((item, index) => {
        const bot = typeof item === 'string' ? item : item?.bot ?? item?.id ?? ''
        if (!bot) return null
        const held = memberTickets(tickets, bot)
        const history = memberHistory(tickets, bot).length
        const working = held.find(ticket => ticket.state === 'working' || ticket.state === 'running')
        return <React.Fragment key={`${bot}-${index}`}>

        <button type="button" className="sa-ck-collab-node node" aria-haspopup="dialog"
          title={pt(t, 'ck.collab.open')} onClick={() => onOpenMembers?.(bot)}>
          <span className="sa-ck-collab-avatar node-avatar" aria-hidden="true">{String(bot).slice(0, 2)}</span>
          <span className="sa-ck-collab-body node-body">
            <span className="node-top"><span className="sa-ck-collab-name node-name">{bot}</span></span>
            <span className="sa-ck-collab-work node-work">{working
              ? pt(t, 'ck.collab.working', { id: working.id })
              : held.length ? pt(t, history ? 'ck.collab.heldHistory' : 'ck.collab.held', { count: held.length, history })
                : history ? pt(t, 'ck.collab.idleHistory', { history }) : pt(t, 'ck.collab.idle')}</span>
          </span>
        </button>
        </React.Fragment>
      })}
    </div>
  </div>
}

const GOAL_COLLAB_STATUS_TONE = { preparing: 'info', active: 'outline', paused: 'warning', closed: 'quiet' }
const GOAL_COLLAB_STATUS_KEYS = {
  preparing: 'ck.goalCollab.status.preparing',
  active: 'ck.goalCollab.status.active',
  paused: 'ck.goalCollab.status.paused',
  closed: 'ck.goalCollab.status.closed',
}
const GOAL_COLLAB_INSTANCE_KEYS = {
  planned: 'ck.goalCollab.instance.planned',
  idle: 'ck.goalCollab.instance.idle',
  running: 'ck.goalCollab.instance.running',
  waiting: 'ck.goalCollab.instance.waiting',
  handoff: 'ck.goalCollab.instance.handoff',
  exited: 'ck.goalCollab.instance.exited',
  'needs-reassignment': 'ck.goalCollab.instance.needs-reassignment',
  missing: 'ck.goalCollab.instance.missing',
}
const GOAL_COLLAB_RUN_KEYS = {
  running: 'ck.goalCollab.run.running',
  succeeded: 'ck.goalCollab.run.succeeded',
  failed: 'ck.goalCollab.run.failed',
}
const GOAL_COLLAB_TASK_KEYS = Object.fromEntries(['planned', 'waiting', 'ready', 'active', 'succeeded', 'failed', 'stopped', 'obsolete']
  .map(status => [status, `ck.goalCollab.task.${status}`]))
const GOAL_COLLAB_CONCLUSION_KEYS = Object.fromEntries(['submitted', 'accepted', 'rejected']
  .map(status => [status, `ck.goalCollab.conclusion.${status}`]))
const GOAL_COLLAB_EVENT_KEYS = Object.fromEntries(['pending', 'done', 'delivered']
  .map(status => [status, `ck.goalCollab.event.${status}`]))
const GOAL_COLLAB_POLICY_FLAGS = [
  ['autoStart', 'ck.goalCollab.policy.autoStart'],
  ['autoRun', 'ck.goalCollab.policy.autoRun'],
  ['autoDispatch', 'ck.goalCollab.policy.autoDispatch'],
  ['autoAcceptConclusion', 'ck.goalCollab.policy.autoAcceptConclusion'],
  ['autoWake', 'ck.goalCollab.policy.autoWake'],
]

/** Goal-sheet coordination summary. `null` means a new Host with no collaboration (empty state); an `undefined`
 *  collaboration means an older Host without the projection field — render nothing and keep the legacy sheet. */
function GoalCollabSummary({ collaboration }) {
  const { t, navigate } = usePanel()
  if (!collaboration) return null
  const policy = collaboration.policy ?? {}
  const policyChips = GOAL_COLLAB_POLICY_FLAGS.filter(([key]) => policy[key] === true).map(([key, labelKey]) => (
    <Tag key={key} tone="outline">{pt(t, labelKey)}</Tag>))
  const adopt = Array.isArray(policy.autoAdopt) ? policy.autoAdopt : []
  if (adopt.length) {
    const scope = adopt.map(item => item === 'ordinary' ? pt(t, 'ck.goalCollab.adopt.ordinary')
      : item === 'initial' ? pt(t, 'ck.goalCollab.adopt.initial') : String(item)).join(' / ')
    policyChips.push(<Tag key="autoAdopt" tone="outline">{pt(t, 'ck.goalCollab.policy.autoAdopt', { scope })}</Tag>)
  }
  const observation = collaboration.observation && typeof collaboration.observation === 'object' ? collaboration.observation : null
  const obsCount = Number(observation?.count)
  const obsThreshold = Number(observation?.threshold)
  const hasObservation = Boolean(observation) && Number.isFinite(obsCount) && Number.isFinite(obsThreshold) && obsThreshold > 0
  const obsPrompted = hasObservation && (['prompted', 'read', 'ignored', 'timedOut', 'closed'].includes(observation.status)
    || ['prompted', 'read', 'ignored', 'timedOut', 'closed'].includes(observation.prompt?.status) || obsCount >= obsThreshold)
  const coordinator = collaboration.coordinator
  const coordinatorStatus = coordinator?.status ? (GOAL_COLLAB_INSTANCE_KEYS[coordinator.status] ?? null) : null
  const event = collaboration.latestEvent
  const conclusion = collaboration.latestConclusion
  const budget = collaboration.budget && typeof collaboration.budget === 'object' ? collaboration.budget : {}
  const usedTokens = Math.max(0, Number(budget.usedTokens) || 0)
  const usedRuns = Math.max(0, Number(budget.usedRuns) || 0)
  const maxRuns = Number(budget.maxRuns) > 0 ? ` / ${budget.maxRuns}` : ''
  const latestRun = collaboration.coordinatorRun ?? null
  const taskRows = Array.isArray(collaboration.tasks) ? collaboration.tasks : []
  const eventRows = Array.isArray(collaboration.recentEvents) ? collaboration.recentEvents : []
  const conclusionRows = Array.isArray(collaboration.recentConclusions) ? collaboration.recentConclusions : []
  return <section className="sa-ck-goal-collab" data-collab={collaboration.id ?? 'active'}
    aria-label={pt(t, 'ck.goalCollab.title')}>
    <div className="sa-ck-goal-collab-head">
      <span className="sa-ck-goal-collab-title">{pt(t, 'ck.goalCollab.title')}</span>
      <Tag tone={GOAL_COLLAB_STATUS_TONE[collaboration.status] ?? 'quiet'}>
        {pt(t, GOAL_COLLAB_STATUS_KEYS[collaboration.status] ?? 'ck.goalCollab.status.active')}
      </Tag>
      {coordinator ? <button type="button" className="sa-link-button sa-ck-goal-collab-name"
        title={pt(t, 'ck.goalCollab.openInstance')}
        onClick={() => navigate({ page: 'members', member: 'instances', id: coordinator.instanceId })}>
        {coordinator.name || coordinator.instanceId}
      </button> : null}
      <span className="sa-hint">{pt(t, 'ck.goalCollab.counts', {
        open: Number(collaboration.openTaskCount ?? 0),
        total: Number(collaboration.taskCount ?? 0),
        instances: Number(collaboration.instanceCount ?? 0),
      })}</span>
      {obsPrompted ? <Tag tone="info">{pt(t, 'ck.goalCollab.observationPrompt')}</Tag> : null}
      <button type="button" className="sa-link-button sa-ck-goal-collab-open"
        onClick={() => navigate({ page: 'members', member: 'collaborations', id: collaboration.id })}>
        {pt(t, 'ck.goalCollab.open')}
      </button>
    </div>
    <details className="sa-ck-fold">
      <summary>{pt(t, 'ck.collab.details')}</summary>
      <div className="sa-ck-fold-body">
        <dl className="sa-ck-goal-collab-grid">
          <div className="sa-ck-goal-collab-item">
            <dt>{pt(t, 'ck.goalCollab.coordinator')}</dt>
            <dd>
              {coordinator
                ? <>
                  <span className="sa-mono sa-ck-goal-collab-id">{collaboration.id}</span>
                  {coordinator.status
                    ? <Tag tone={coordinator.status === 'active' || coordinator.status === 'running' ? 'outline' : 'quiet'}>
                      {coordinatorStatus ? pt(t, coordinatorStatus) : String(coordinator.status)}
                    </Tag>
                    : null}
                </>
                : <span className="sa-hint">{pt(t, 'ck.goalCollab.noCoordinator')}</span>}
            </dd>
          </div>
          <div className="sa-ck-goal-collab-item">
            <dt>{pt(t, 'ck.goalCollab.policy')}</dt>
            <dd className="sa-ck-goal-collab-chips">
              {policyChips.length ? policyChips : <span className="sa-hint">{pt(t, 'ck.goalCollab.policyNone')}</span>}
            </dd>
          </div>
          {hasObservation ? <div className="sa-ck-goal-collab-item sa-ck-goal-observation">
            <dt>{pt(t, 'ck.goalCollab.observation', { count: obsCount, threshold: obsThreshold })}</dt>
            <dd>{obsPrompted ? <Tag tone="info">{pt(t, 'ck.goalCollab.observationPrompt')}</Tag> : null}</dd>
          </div> : null}
          <div className="sa-ck-goal-collab-item">
            <dt>{pt(t, 'ck.goalCollab.latestEvent')} / {pt(t, 'ck.goalCollab.latestConclusion')}</dt>
            <dd className="sa-ck-goal-collab-times">
              <span>
                {pt(t, 'ck.goalCollab.latestEvent')}：
                {event
                  ? <><span className="sa-mono">{event.kind ?? event.id ?? '—'}</span>{event.at ? <> · <When at={event.at} /></> : null}</>
                  : <span className="sa-hint">{pt(t, 'ck.goalCollab.noEvents')}</span>}
              </span>
              <span>
                {pt(t, 'ck.goalCollab.latestConclusion')}：
                {conclusion
                  ? <><span>{pt(t, GOAL_COLLAB_CONCLUSION_KEYS[conclusion.status] ?? 'ck.goalCollab.conclusion.submitted')}</span>{conclusion.at ? <> · <When at={conclusion.at} /></> : null}</>
                  : <span className="sa-hint">{pt(t, 'ck.goalCollab.noConclusion')}</span>}
              </span>
            </dd>
          </div>
          <div className="sa-ck-goal-collab-item">
            <dt>{pt(t, 'ck.goalCollab.usage')}</dt>
            <dd className="sa-ck-goal-collab-times">
              <span>{pt(t, 'ck.goalCollab.budgetTokens', { used: usedTokens })} · {pt(t, 'ck.goalCollab.budgetRuns', { used: usedRuns, max: maxRuns })}</span>
              <span>
                {pt(t, 'ck.goalCollab.latestRun')}：
                {latestRun
                  ? <>{pt(t, GOAL_COLLAB_RUN_KEYS[latestRun.status] ?? 'ck.goalCollab.run.none')}
                    {latestRun.usage ? <> · {pt(t, 'ck.goalCollab.run.tokens', { tokens: Math.max(0, Number(latestRun.usage.total_tokens ?? latestRun.usage.tokens) || 0) })}</> : null}
                    {latestRun.finishedAt ?? latestRun.startedAt ? <> · <When at={latestRun.finishedAt ?? latestRun.startedAt} /></> : null}</>
                  : <span className="sa-hint">{pt(t, 'ck.goalCollab.run.none')}</span>}
              </span>
            </dd>
          </div>
        </dl>
        <div className="sa-ck-goal-collab-detail">
          <div className="sa-ck-goal-collab-item">
            <span className="sa-ck-goal-collab-sub">{pt(t, 'ck.goalCollab.tasks')}</span>
            {taskRows.length ? <ul className="sa-ck-goal-collab-list">{taskRows.map(task => <li key={task.id ?? task.title}>
              <span className="sa-mono">{task.id}</span>
              <span>{task.title ?? task.id}</span>
              <Tag tone={task.status === 'failed' ? 'warning' : task.status === 'succeeded' ? 'outline' : 'quiet'}>
                {pt(t, GOAL_COLLAB_TASK_KEYS[task.status] ?? 'ck.goalCollab.task.planned')}
              </Tag>
              {task.instanceName || task.instanceId
                ? <span className="sa-hint">{task.instanceName ?? task.instanceId}{task.instanceStatus
                  ? ` · ${pt(t, GOAL_COLLAB_INSTANCE_KEYS[task.instanceStatus] ?? 'ck.goalCollab.instance.idle')}` : ''}</span> : null}
              {task.ticketId ? <span className="sa-hint sa-mono">{task.ticketId}{task.ticketStatus ? ` · ${task.ticketStatus}` : ''}</span> : null}
            </li>)}</ul> : <span className="sa-hint">{pt(t, 'ck.goalCollab.noTasks')}</span>}
          </div>
          <div className="sa-ck-goal-collab-item">
            <span className="sa-ck-goal-collab-sub">{pt(t, 'ck.goalCollab.recentEvents')}</span>
            {eventRows.length ? <ul className="sa-ck-goal-collab-list">{eventRows.slice().reverse().map((row, index) => <li key={row.id ?? `event-${index}`}>
              <span className="sa-mono">{row.kind ?? row.id ?? '—'}</span>
              {row.status ? <Tag tone={row.status === 'pending' ? 'info' : 'quiet'}>
                {pt(t, GOAL_COLLAB_EVENT_KEYS[row.status] ?? 'ck.goalCollab.event.done')}</Tag> : null}
              {Number(row.occurrences) > 1 ? <span className="sa-hint">{pt(t, 'ck.goalCollab.eventOccurrences', { count: Number(row.occurrences) })}</span> : null}
              {row.at ? <When at={row.at} /> : null}
            </li>)}</ul> : <span className="sa-hint">{pt(t, 'ck.goalCollab.noEvents')}</span>}
          </div>
          <div className="sa-ck-goal-collab-item">
            <span className="sa-ck-goal-collab-sub">{pt(t, 'ck.goalCollab.recentConclusions')}</span>
            {conclusionRows.length ? <ul className="sa-ck-goal-collab-list">{conclusionRows.slice().reverse().map((row, index) => <li key={row.id ?? `conclusion-${index}`}>
              <span className="sa-mono">{row.id ?? '—'}</span>
              <Tag tone={row.status === 'accepted' ? 'outline' : row.status === 'rejected' ? 'warning' : 'info'}>
                {pt(t, GOAL_COLLAB_CONCLUSION_KEYS[row.status] ?? 'ck.goalCollab.conclusion.submitted')}
              </Tag>
              {row.summary ? <span className="sa-hint">{row.summary}</span> : null}
              {row.at ? <When at={row.at} /> : null}
            </li>)}</ul> : <span className="sa-hint">{pt(t, 'ck.goalCollab.noConclusion')}</span>}
          </div>
        </div>
      </div>
    </details>
  </section>
}

/** §13.9/prototype: the collab chain opens a drawer that lists each participant as a `member-row` — who it is, what it
 *  is holding right now, and its role — instead of leaving the chain as a non-interactive strip. */
function MembersDrawer({ goal, queue, open, onClose }) {
  const { t } = usePanel()
  const panelRef = useRef(undefined)
  useDialogKeys(open, onClose, panelRef)
  if (!goal || !open) return null
  const tickets = phaseLaneTickets(goal, queue)
  const participants = goalMembers(goal, tickets)
  const rows = participants.map(item => {
    const bot = typeof item === 'string' ? item : item?.bot ?? item?.id ?? ''
    const role = typeof item === 'string' ? '' : item?.role ?? ''
    const held = bot ? memberTickets(tickets, bot) : []
    const history = bot ? memberHistory(tickets, bot).length : 0
    const working = held.find(ticket => ticket.state === 'working' || ticket.state === 'running')
    return { bot, role, work: working
      ? pt(t, 'ck.collab.working', { id: working.id })
      : held.length ? pt(t, history ? 'ck.collab.heldHistory' : 'ck.collab.held', { count: held.length, history })
        : history ? pt(t, 'ck.collab.idleHistory', { history }) : pt(t, 'ck.collab.idle') }
  }).filter(row => row.bot)
  return <div className="sa-ck-drawer sa-proto" role="presentation">
    <div className="sa-ck-drawer-mask" aria-hidden="true" onClick={onClose} />
    <div ref={panelRef} tabIndex={-1} className="sa-ck-drawer-panel sa-members-drawer" role="dialog" aria-modal="true" aria-label={pt(t, 'ck.members.title')}>
      <div className="sa-ck-drawer-head drawer-head">
        <span className="drawer-title">{pt(t, 'ck.members.title')}</span>
        <IconButton className="icon-btn" icon={<Icon name="close" size={16} />} label={pt(t, 'ck.members.close')} onClick={onClose} />
      </div>
      <div className="sa-ck-drawer-body drawer-body">
        <p className="sa-hint drawer-lede">{pt(t, 'ck.members.hint')}</p>
        <div className="sa-members-rows member-list">{rows.map(row => <div key={row.bot} className="member-row">
          <span className="node-avatar" aria-hidden="true">{String(row.bot).slice(0, 2)}</span>
          <span className="member-row-body">
            <span className="member-row-name">{row.bot}</span>
            <span className="member-row-desc">{row.work}</span>
          </span>
          {row.role ? <span className="chip outline">{row.role}</span> : null}
        </div>)}</div>
      </div>
    </div>
  </div>
}

/** §8/§13.6: 成果包 is the three-column package a person reads when deciding whether to accept the round — 要求 (what the
 * scope promises), 达成 (what the projection says is met, never recomputed here), 证据 (the links the conditions carry).
 * No endpoint of its own: everything is already on the projection.
 */
function DeliverablePackage({ goal, open, onClose, onOpenTicket, onOpenAc }) {
  const { t } = usePanel()
  if (!goal) return null
  const progress = progressOf(goal)
  const rows = packageAcRows(goal)
  const met = rows.filter(row => row?.state === 'met')
  const scope = (Array.isArray(goal.scope) ? goal.scope : []).map(item => typeof item === 'string' ? item
    : [item?.uc, ...(Array.isArray(item?.acIds) ? item.acIds : [])].filter(Boolean).join(' · ')).filter(Boolean)
  const stateLabel = state => pt(t, `ck.package.state.${['met', 'unmet', 'waiting'].includes(state) ? state : 'unknown'}`)
  const evidenceText = item => item.label || item.type || item.acId || item.ticket || pt(t, 'ck.package.other')
  const renderEvidence = (item, index) => {
    const label = evidenceText(item)
    const href = safeHttpUrl(item.href)
    const internal = typeof item.href === 'string' && item.href.startsWith('/superagent')
    const key = `${item.acId}|${item.type}|${item.ticket}|${item.href}|${index}`
    if (href) return <ExternalLink key={key} href={href}>{label}</ExternalLink>
    if (item.ticket && !item.manual) {
      return <button key={key} type="button" className="link-btn sa-ck-package-open"
        aria-label={pt(t, 'ck.package.openTicket', { ticket: item.ticket })}
        onClick={() => { onClose?.(); onOpenTicket?.(item.ticket) }}>{label}</button>
    }
    if (item.acId && (internal || item.manual || item.type === '人工')) {
      return <button key={key} type="button" className="link-btn sa-ck-package-open"
        aria-label={pt(t, 'ck.package.openAc', { ac: item.acId })}
        onClick={() => { onClose?.(); onOpenAc?.(item.acId) }}>{label}</button>
    }
    if (item.acId) {
      return <button key={key} type="button" className="link-btn sa-ck-package-open"
        aria-label={pt(t, 'ck.package.openAc', { ac: item.acId })}
        onClick={() => { onClose?.(); onOpenAc?.(item.acId) }}>{label}</button>
    }
    if (item.ticket) {
      return <button key={key} type="button" className="link-btn sa-ck-package-open"
        aria-label={pt(t, 'ck.package.openTicket', { ticket: item.ticket })}
        onClick={() => { onClose?.(); onOpenTicket?.(item.ticket) }}>{label}</button>
    }
    return <span key={key} className="sa-hint">{label}</span>
  }
  const exportText = rows.map(row => [
    row.id,
    row.title || '—',
    stateLabel(row.state),
    row.evidence.map(item => `${item.type || pt(t, 'ck.package.other')}: ${evidenceText(item)}${item.ticket ? ` (${item.ticket})` : ''}`).join('; ') || pt(t, 'ck.package.noEvidence'),
  ].join('\t')).join('\n')
  return <Modal open={open} onClose={onClose} title={pt(t, 'ck.package.title')} closeLabel={t('cancel')}>
    <div className="sa-ck-package detail-section">
      <div className="sa-ck-package-head">
        <div className="sa-ck-package-scope">
          {scope.length ? <span className="chip outline">{pt(t, 'ck.package.scope', { scope: scope.join('、') })}</span> : null}
          {progress.readProblem ? <span className="sa-hint sa-info-warn">{pt(t, 'ck.progress.unavailable')}</span> : null}
        </div>
        <CopyButton value={exportText} label={pt(t, 'ck.package.copy')} />
      </div>
      <h3>{pt(t, 'ck.package.checklist')}</h3>
      {rows.length ? <div className="sa-ck-table-wrap" role="region" aria-label={pt(t, 'ck.package.checklist')} tabIndex={0}>
        <table className="sa-ck-table sa-ck-package-table">
          <caption className="sa-sr-only">{pt(t, 'ck.package.checklist')}</caption>
          <thead><tr>
            <th scope="col">{pt(t, 'ck.package.ac')}</th>
            <th scope="col">{pt(t, 'ck.package.requirement')}</th>
            <th scope="col">{pt(t, 'ck.package.verdict')}</th>
            <th scope="col">{pt(t, 'ck.package.evidenceCol')}</th>
          </tr></thead>
          <tbody>{rows.map(row => <tr key={row.id} data-ac-id={row.id} data-state={row.state}>
            <td className="sa-mono">{row.id}</td>
            <td>{row.title || '—'}{row.type ? <span className="sa-hint"> · {row.type}</span> : null}</td>
            <td><span className={`chip ${row.state === 'met' ? 'success' : row.state === 'unmet' ? 'warn' : 'muted'}`}>
              {stateLabel(row.state)}
            </span></td>
            <td>{row.evidence.length
              ? <ul className="sa-ck-package-evidence">{row.evidence.map((item, index) => <li key={`${row.id}-${index}`}>
                {renderEvidence(item, index)}</li>)}</ul>
              : <span className="sa-hint">{pt(t, 'ck.package.noEvidence')}</span>}</td>
          </tr>)}</tbody>
        </table>
      </div> : <p className="sa-hint">{pt(t, 'ck.package.noAcs')}</p>}
      <details className="sa-ck-package-meta">
        <summary>{pt(t, 'ck.package.meta')}</summary>
        <ul>
          <li>{pt(t, 'ck.package.acs', { passed: progress.passed ?? 0, total: progress.total ?? 0 })}</li>
          <li>{pt(t, 'ck.package.round', { round: goal.round ?? 0, max: goal.maxRounds ?? 5 })}</li>
          {Number(goal.budget?.usedTokens ?? 0) > 0
              ? <li>{pt(t, 'ck.package.usedTokens', { tokens: Number(goal.budget.usedTokens).toLocaleString('zh-CN'), runs: Number(goal.budget.reportedRuns ?? 0) })}</li>
              : null}
          {met.length ? <li>{pt(t, 'ck.package.met', { count: met.length })}</li> : null}
        </ul>
      </details>
    </div>
  </Modal>
}

function GoalCommentModal({ goal, open, initialKind, stopped, busy, onClose, onSubmit }) {
  const { t } = usePanel()
  const [kind, setKind] = useState(initialKind === 'negate' ? 'negate' : 'augment')
  const [text, setText] = useState('')
  const [historyOpen, setHistoryOpen] = useState(false)
  const areaRef = useRef(null)
  useEffect(() => {
    if (!open) return undefined
    setKind(initialKind === 'negate' ? 'negate' : 'augment')
    setText('')
    setHistoryOpen(false)
  }, [open, initialKind])
  const corrections = Array.isArray(goal?.corrections) ? goal.corrections : []
  const send = async () => {
    const value = text.trim()
    if (!value || busy) return
    const ok = await onSubmit(kind, value)
    if (ok) { setText(''); onClose() }
  }
  return <Modal open={open} onClose={onClose} title={pt(t, 'ck.comment.title')}
    description={pt(t, stopped ? 'ck.comment.stopped' : 'ck.comment.hint')}
    footer={<>
      <Button variant="ghost" onClick={onClose}>{t('cancel')}</Button>
      <Button variant="primary" disabled={busy || !text.trim()} onClick={() => { void send() }}>
        {pt(t, 'ck.comment.send')}</Button>
    </>}>
    <div className="sa-ck-comment">
      <div className="sa-ck-presets" role="group" aria-label={pt(t, 'ck.comment.kind')}>
        <Button size="sm" variant={kind === 'augment' ? 'outline' : 'ghost'}
          onClick={() => { setKind('augment'); setText(prev => prev.trim() ? prev : pt(t, 'ck.composer.presetContinue')) }}>
          {pt(t, 'ck.composer.presetContinue')}</Button>
        <Button size="sm" variant={kind === 'negate' ? 'outline' : 'ghost'}
          onClick={() => { setKind('negate'); setText('') }}>{pt(t, 'ck.composer.presetNegate')}</Button>
      </div>
      <label className={`correction-field${kind === 'negate' ? ' is-negative' : ''}`}>
        <span className="sa-sr-only">{pt(t, 'ck.composer.title')}</span>
        <textarea ref={areaRef} className="sa-textarea" rows={4} maxLength={2000} value={text}
          placeholder={pt(t, kind === 'negate' ? 'ck.composer.placeholder' : 'ck.composer.placeholderAugment')}
          aria-label={pt(t, 'ck.composer.title')}
          onChange={event => setText(event.target.value)} onKeyDown={event => {
            if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); void send() }
          }} />
      </label>
      <div className="sa-ck-comment-history">
        {corrections.length
          ? <DisclosureRow icon="list" title={pt(t, 'ck.comment.history', { count: corrections.length })}
            open={historyOpen} onToggle={() => setHistoryOpen(!historyOpen)}>
            <ul className="sa-ck-correction-list">{corrections.map((row, index) => <li key={`${row.at ?? index}`} className="sa-ck-correction-row">
              <span className="sa-mono">{row.kind === 'negate' ? pt(t, 'ck.action.negate') : pt(t, 'ck.action.augment')}</span>
              <span className="sa-ck-correction-text">{row.text}</span>
              {row.at ? <When at={row.at} /> : null}
            </li>)}</ul>
          </DisclosureRow>
          : <p className="sa-hint">{pt(t, 'ck.comment.empty')}</p>}
      </div>
    </div>
  </Modal>
}

function ActivityBlock({ goal }) {
  const { t } = usePanel()
  const rows = (Array.isArray(goal?.activity) ? goal.activity : Array.isArray(goal?.events) ? goal.events
    : Array.isArray(goal?.corrections) ? goal.corrections.filter(row => row && row.text).map(row => ({ at: row.at,
      text: `${row.kind === 'negate' ? pt(t, 'ck.activity.negate') : pt(t, 'ck.activity.augment')}：${row.text}` })) : []).slice(-8)
  return <Section title={pt(t, 'ck.activity.title')}>
    {rows.length ? <div className="sa-ck-activity">{rows.map((row, index) => {
      const at = row?.at ?? row?.updatedAt ?? row?.time
      const text = codedText(t, row?.text ?? row?.message ?? row?.label ?? String(row), row?.textI18n)
      return <div key={row?.id ?? `${index}-${at ?? ''}`} className="sa-ck-activity-row">
        <When at={at} />
        <span className="sa-ck-activity-text">{text}</span>
      </div>
    })}</div> : <p className="sa-hint">{pt(t, 'ck.activity.empty')}</p>}
  </Section>
}

function RepoProbe({ goal, onDone }) {
  const { t, call, notify } = usePanel()
  const [probe, setProbe] = useState(undefined)
  const run = useAction(async () => {
    const result = await call('POST engine/repo/:id/probe', { id: goal.repo })
    setProbe(result)
    notify(pt(t, 'ck.action.probeDone', { level: result?.level ?? '—' }))
    onDone?.()
  })
  return <details className="sa-ck-probe">
    <summary>{pt(t, 'ck.probe.title')}</summary>
    <div className="sa-ck-probe-body">
      <Button size="sm" variant="outline" disabled={run.busy || !goal.repo} onClick={() => { void run.run() }}>{pt(t, 'ck.probe.run')}</Button>
      {probe ? <>
        <div className="sa-hint">{pt(t, 'ck.probe.level', { level: probe.level ?? '—' })}</div>
        {probe.method ? <div className="sa-hint">{pt(t, 'ck.probe.method', {
          profile: probe.method.profile ?? '—',
          mode: probe.method.mode === 'shadow' ? pt(t, 'ck.new.methodModeShadow') : pt(t, 'ck.new.methodModeEnforce'),
          risk: probe.method.risk ?? '—',
          digest: String(probe.method.digest ?? '').slice(0, 12) || '—',
        })}{Array.isArray(probe.method.gaps) && probe.method.gaps.length
          ? ` · ${pt(t, 'ck.probe.methodGaps', { count: probe.method.gaps.length })}` : ''}</div> : null}
        {probe.method?.error ? <div className="sa-hint">{probe.method.error.file}:{probe.method.error.line} {probe.method.error.message}</div> : null}
        {Array.isArray(probe.gaps) && probe.gaps.length
          ? <div className="warn-box">{probe.gaps.map(gap => <div key={gap} className="warn-item">
            <Icon name="alert" size={14} /><span>{gap}</span>
          </div>)}</div> : null}
        {probe.specsPath ? <div className="sa-hint sa-mono">{probe.specsPath}{probe.acCount !== undefined ? ` · ${probe.acCount} AC` : ''}</div> : null}
        {probe.error ? <div className="sa-hint">{probe.error.file}:{probe.error.line} {probe.error.message}</div> : null}
        {probe.nextAction ? <div className="sa-hint">{pt(t, 'ck.probe.next', { next: probe.nextAction })}</div> : null}
      </> : null}
    </div>
  </details>
}

function StopModal({ goal, open, onClose, onStopped }) {
  const { t, call, notify } = usePanel()
  const [reason, setReason] = useState('')
  useEffect(() => { if (open) setReason('') }, [open])
  const stop = useAction(async () => {
    await call('POST engine/goal/:id/action', { id: goal.id, body: { action: 'goal.stop', payload: { note: reason.trim() } } })
    notify(pt(t, 'ck.action.stopped', { id: goal.id }))
    onStopped?.()
    onClose()
  })
  return <Modal open={open} onClose={onClose} title={pt(t, 'ck.action.stopTitle')}
    description={pt(t, 'ck.action.stopHint')}
    footer={<>
      <Button variant="ghost" onClick={onClose}>{t('cancel')}</Button>
      <Button variant="danger" disabled={stop.busy} onClick={() => { void stop.run() }}>{pt(t, 'ck.action.stop')}</Button>
    </>}>
    <label className="sa-field"><span className="sa-field-head">{pt(t, 'ck.action.stopReason')}</span>
      <textarea className="sa-textarea" rows={3} maxLength={500} value={reason}
        placeholder={pt(t, 'ck.action.stopPlaceholder')} onChange={event => setReason(event.target.value)} /></label>
  </Modal>
}

function DeleteGoalModal({ goal, open, onClose, onDeleted }) {
  const { t, call, notify } = usePanel()
  const [requestId, setRequestId] = useState('')
  const [problem, setProblem] = useState('')
  useEffect(() => {
    if (!open) return
    setRequestId(`goal-del-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`)
    setProblem('')
  }, [open, goal?.id])
  const remove = useAction(async () => {
    try {
      const data = await call('POST engine/goal/:id/action', { id: goal.id,
        body: { action: 'goal.delete', payload: { confirm: true, requestId } } })
      notify(pt(t, 'ck.action.deleteDone', { id: goal?.id ?? '' }))
      onDeleted?.(data)
      onClose()
      return true
    } catch (error) { setProblem(errorTextOf(error)); return false }
  })
  const tickets = Array.isArray(goal?.tickets) ? goal.tickets : []
  const terminal = new Set(['deployed', 'merged', 'closed', 'dismissed', 'superseded', 'stopped', 'failed',
    'ci-failed', 'deploy-failed', 'accepted', 'done', 'dry-run'])
  const openCount = tickets.filter(ticket => !terminal.has(String(ticket.state ?? ticket.status ?? ''))).length
  const workflowCount = goal?.workflow && !goal.workflow.legacy && goal.workflow.template ? 1 : 0
  return <Modal open={open} onClose={onClose} title={pt(t, 'ck.action.deleteTitle')}
    description={pt(t, 'ck.action.deleteHint')}
    footer={<>
      <Button variant="ghost" onClick={onClose}>{t('cancel')}</Button>
      <Button variant="danger" disabled={remove.busy || !requestId}
        onClick={() => { void remove.run() }}>{pt(t, 'ck.action.deleteConfirm')}</Button>
    </>}>
    <ul className="sa-hint sa-ck-delete-list">
      <li>{pt(t, 'ck.action.deleteTickets', { count: openCount })}</li>
      <li>{pt(t, 'ck.action.deleteWorkflow', { count: workflowCount })}</li>
      <li>{pt(t, 'ck.action.deleteKeep')}</li>
    </ul>
    {problem ? <p className="sa-error" role="alert">{problem}</p> : null}
  </Modal>
}

function RoundFacts({ rounds, onAdjust = undefined, disabled = false }) {
  const { t } = usePanel()
  if (!rounds) return null
  return <div className="sa-ck-rounds">
    <div className="sa-ck-manual-head">
      <span className="sa-ck-evidence-title">{pt(t, 'ck.rounds.title')}</span>
      {onAdjust ? <Button size="sm" variant="outline" disabled={disabled || rounds.pending || !rounds.snapshot}
        onClick={onAdjust}>{pt(t, 'ck.rounds.open')}</Button> : null}
    </div>
    <dl className="sa-ck-round-facts">
      {['authorized', 'repoLimit', 'effective', 'used'].map(key => <div key={key}>
        <dt>{pt(t, `ck.rounds.${key}`)}</dt>
        <dd>{key === 'repoLimit' && rounds[key] === null ? pt(t, 'ck.rounds.noRepoLimit') : rounds[key] ?? '—'}</dd>
      </div>)}
    </dl>
    {rounds.pending ? <p className="sa-hint sa-info-warn" role="status">{pt(t, 'ck.rounds.pending')}</p> : null}
    {rounds.authorization === 'unverified' ? <p className="sa-hint">{pt(t, 'ck.rounds.unverified')}</p> : null}
  </div>
}

const workflowRequestId = prefix => `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
const keepWorkflowDraft = (key, value) => {
  try { if (value) globalThis.sessionStorage?.setItem(key, JSON.stringify(value)); else globalThis.sessionStorage?.removeItem(key) } catch { /* private mode: keep the mounted draft */ }
}
const readWorkflowDraft = key => {
  try { return JSON.parse(globalThis.sessionStorage?.getItem(key) || 'null') } catch { return null }
}

function WorkflowRoundsModal({ goal, open, onClose, onSaved }) {
  const { t, call } = usePanel()
  const rounds = goal?.workflow?.rounds
  const contract = goal?.workflow?.contract ?? {}
  const [draft, setDraft] = useState({})
  const [busy, setBusy] = useState(false)
  const inFlight = useRef(false), generation = useRef(0)
  const storageKey = `sa.roundAdjustment.v1:${goal?.id ?? ''}`
  const frame = () => ({ expectedBudgetRevision: rounds?.revision, expectedBudgetSnapshot: rounds?.snapshot,
    expectedRevision: contract.revision, expectedTarget: String(contract.target ?? '') })
  useEffect(() => {
    const token = ++generation.current
    if (!open) return
    const stored = readWorkflowDraft(storageKey)
    setDraft(stored && stored.goalId === goal.id ? { ...stored, status: stored.status === 'sending' ? 'unknown' : stored.status }
      : { goalId: goal.id, maxRounds: String(rounds?.authorized ?? ''), reason: '', requestId: workflowRequestId('round'),
        ...frame(), status: 'idle', error: '' })
    return () => { if (generation.current === token) generation.current++ }
  }, [open, goal?.id])
  const update = next => { setDraft(next); keepWorkflowDraft(storageKey, next.status === 'saved' ? null : next) }
  // Functional update: consecutive edits must compose instead of the last one overwriting earlier fields.
  const edit = patch => setDraft(current => {
    const next = { ...current, ...patch, error: '' }
    keepWorkflowDraft(storageKey, next.status === 'saved' ? null : next)
    return next
  })
  const max = Math.min(20, rounds?.repoLimit ?? 20)
  const number = Number(draft.maxRounds)
  const invalid = !/^\d+$/.test(String(draft.maxRounds ?? '')) || !Number.isInteger(number) || number < 1 || number > max
  const reasonInvalid = !String(draft.reason ?? '').trim() || String(draft.reason).trim().length > 500
  const changed = draft.expectedBudgetSnapshot !== rounds?.snapshot
  const locked = ['sending', 'checking', 'unknown', 'pending', 'saved'].includes(draft.status)
  const inactive = goal?.state === 'done' || goal?.projection?.state === 'done' || goal?.workflow?.blocked || goal?.workflow?.readProblem
  const close = () => { if (!inFlight.current) onClose() }
  const saved = async (receipt, next) => {
    update({ ...next, receipt, status: 'saved', error: '' })
    try { await onSaved?.() } catch { setDraft(current => ({ ...current, error: pt(t, 'ck.rounds.refreshFailed') })) }
  }
  const submit = async () => {
    const recovering = draft.status === 'pending'
    if (inFlight.current || inactive || invalid || reasonInvalid || !rounds?.snapshot
      || (!recovering && (locked || changed || rounds.pending))) return
    const body = recovering ? draft.body : { maxRounds: number, reason: String(draft.reason).trim(),
      expectedBudgetRevision: draft.expectedBudgetRevision, expectedBudgetSnapshot: draft.expectedBudgetSnapshot,
      expectedRevision: draft.expectedRevision, expectedTarget: draft.expectedTarget, requestId: draft.requestId }
    if (!body) return
    const content = JSON.stringify({ ...body, requestId: '' })
    if (!recovering && draft.content && draft.content !== content) body.requestId = workflowRequestId('round')
    const next = { ...draft, requestId: body.requestId, body, content, status: 'sending', error: '' }
    const token = generation.current
    inFlight.current = true; setBusy(true); update(next)
    try {
      const data = await call('POST engine/goal/:id/action', { id: draft.goalId, body: { action: 'goal.range', payload: body } })
      if (token !== generation.current) return
      if (!data?.receipt?.id || data.receipt.requestId !== body.requestId || data.receipt.next?.authorized !== number) {
        update({ ...next, status: 'unknown', error: pt(t, 'ck.rounds.unknown') })
      } else await saved(data.receipt, next)
    } catch (error) {
      if (token !== generation.current) return
      const status = Number(error?.status ?? error?.httpStatus ?? 0)
      update({ ...next, status: status >= 400 && status < 500 ? 'rejected' : 'unknown', error: errorTextOf(error) })
    } finally { inFlight.current = false; setBusy(false) }
  }
  const checkReceipt = async () => {
    if (inFlight.current || !draft.body) return
    const token = generation.current, next = { ...draft, status: 'checking', error: '' }
    inFlight.current = true; setBusy(true); update(next)
    try {
      const data = await call('GET engine/goal/:id/validations', { id: draft.goalId, query: { requestId: draft.requestId } })
      if (token !== generation.current) return
      if (data?.receiptStatus === 'committed' && data.receipt?.requestId === draft.requestId
        && data.receipt?.next?.authorized === Number(draft.body.maxRounds)) await saved(data.receipt, next)
      else update({ ...next, status: data?.receiptStatus === 'absent' ? 'retry' : data?.receiptStatus === 'pending' ? 'pending' : 'unknown',
        error: pt(t, data?.receiptStatus === 'absent' ? 'ck.rounds.absent' : data?.receiptStatus === 'pending' ? 'ck.rounds.pending' : 'ck.rounds.unknown') })
    } catch (error) { if (token === generation.current) update({ ...next, status: 'unknown', error: errorTextOf(error) }) }
    finally { inFlight.current = false; setBusy(false) }
  }
  const receipt = draft.receipt
  return <Modal open={open} onClose={close} title={pt(t, 'ck.rounds.open')} closeLabel={t('cancel')}
    description={pt(t, 'ck.rounds.hint')} footer={<>
      <Button variant="ghost" onClick={close} disabled={busy}>{t('cancel')}</Button>
      {draft.status === 'unknown' || draft.status === 'checking'
        ? <Button variant="primary" disabled={busy} onClick={() => { void checkReceipt() }}>{pt(t, 'ck.rounds.check')}</Button>
        : draft.status !== 'saved' ? <Button variant="primary" disabled={busy || inactive || invalid || reasonInvalid || !rounds?.snapshot
          || (draft.status !== 'pending' && (changed || rounds.pending))} onClick={() => { void submit() }}>
          {pt(t, draft.status === 'pending' ? 'ck.rounds.recover' : 'ck.rounds.save')}</Button> : null}
    </>}>
    <RoundFacts rounds={rounds} />
    {changed && draft.status !== 'saved' ? <div className="sa-hint sa-info-warn" role="alert">
      {pt(t, 'ck.rounds.stale')}
      {!locked ? <Button size="sm" variant="outline" onClick={() => update({ ...draft, ...frame(), body: undefined, content: '',
        requestId: workflowRequestId('round'), status: 'idle', error: '' })}>{pt(t, 'ck.rounds.reviewLatest')}</Button> : null}
    </div> : null}
    <div className="sa-field-grid">
      <label className="sa-field"><span className="sa-field-head">{pt(t, 'ck.rounds.authorized')}</span>
        <Input type="number" min="1" max={max} step="1" value={draft.maxRounds ?? ''} disabled={locked}
          aria-invalid={invalid} aria-describedby="sa-round-number-hint" onChange={event => edit({ maxRounds: event.target.value })} />
        <span id="sa-round-number-hint" className="sa-hint">{pt(t, 'ck.rounds.invalid', { max })}</span></label>
      <label className="sa-field"><span className="sa-field-head">{pt(t, 'ck.rounds.reason')}</span>
        <textarea className="sa-textarea" rows={3} maxLength={500} value={draft.reason ?? ''} disabled={locked}
          aria-invalid={reasonInvalid} aria-describedby="sa-round-reason-hint" onChange={event => edit({ reason: event.target.value })} />
        <span id="sa-round-reason-hint" className="sa-hint">{pt(t, 'ck.rounds.reasonInvalid')}</span></label>
    </div>
    {draft.error ? <p className="sa-error" role={draft.status === 'saved' ? 'status' : 'alert'}>{draft.error}</p> : null}
    {['sending', 'checking', 'unknown'].includes(draft.status) ? <p role="status" className="sa-hint">
      {pt(t, draft.status === 'sending' ? 'ck.rounds.saving' : draft.status === 'checking' ? 'ck.rounds.checking' : 'ck.rounds.unknown')}</p> : null}
    {receipt ? <div role="status" className="sa-ck-round-receipt">
      <p>{pt(t, 'ck.rounds.saved', { before: receipt.previous?.authorized ?? '—', after: receipt.next?.authorized ?? '—' })}</p>
      <p className="sa-hint">{pt(t, 'ck.rounds.receipt', { id: receipt.id, actor: receipt.actor?.id ?? '—', at: receipt.at ?? '—' })}</p>
    </div> : <p className="sa-hint sa-mono sa-ck-wrap">requestId: {draft.requestId ?? '—'}</p>}
  </Modal>
}

function RangeModal(props) {
  return props.goal?.workflow && props.goal.workflow.legacy !== true
    ? <WorkflowRoundsModal {...props} /> : <LegacyRangeModal {...props} />
}

function LegacyRangeModal({ goal, open, onClose, onSaved }) {
  const { t, call, notify } = usePanel()
  const [form, setForm] = useState({ scope: '', env: '', mode: 'loop', maxRounds: '', maxTickets: '', budget: '' })
  // §13.1: an empty scope is not "no scope", it is the repository's whole AC table. Reviewed users kept widening a
  // goal by accident here, so the dialog states that and asks for an explicit confirmation before it saves.
  const [wholeRepo, setWholeRepo] = useState(false)
  useEffect(() => {
    if (!open || !goal) return
    setWholeRepo(false)
    setForm({
      scope: scopeTextOf(goal),
      env: goal.env ?? '',
      mode: goal.mode === 'delivery' ? 'delivery' : 'loop',
      maxRounds: maxRoundsOf(goal) || '',
      maxTickets: maxTicketsOf(goal) || '',
    })
  }, [open, goal?.id])
  const save = useAction(async () => {
    const scope = scopeOfText(form.scope)
    await call('POST engine/goal/:id/action', { id: goal.id, body: { action: 'goal.range', payload: {
      scope, env: form.env.trim(), mode: form.mode,
      maxRounds: Number(form.maxRounds) || undefined, maxTickets: Number(form.maxTickets) || undefined,
    } } })
    // §13.5 v0: this edits the goal in place (a stopped goal resumes); nothing reopens, so the toast says that. The
    // 「打开确认卡草稿」form of `goal.range` is not implemented in v0 and the doc says so.
    notify(pt(t, goal?.stopped ? 'ck.action.rangeResumed' : 'ck.action.rangeSaved'))
    try { await onSaved?.() } catch (error) { notify(errorTextOf(error)) }
    onClose()
  })
  return <Modal open={open} onClose={onClose} title={pt(t, 'ck.range.title')}
    footer={<>
      <Button variant="ghost" onClick={onClose}>{t('cancel')}</Button>
      <Button variant="primary" disabled={save.busy || (scopeOfText(form.scope).length === 0 && !wholeRepo)}
        onClick={() => { void save.run() }}>{pt(t, 'ck.range.submit')}</Button>
    </>}>
    <div className="sa-field-grid">
      {/* Not a <label>: the whole-repo confirmation is itself a label, and one label inside another is invalid HTML —
          clicking the text could focus the textarea instead of toggling the checkbox. */}
      <div className="sa-field sa-field-wide">
        <label className="sa-field-head" htmlFor="sa-ck-range-scope">{pt(t, 'ck.range.scope')}</label>
        <textarea id="sa-ck-range-scope" className="sa-textarea" rows={2} value={form.scope}
          onChange={event => setForm({ ...form, scope: event.target.value })} />
        {scopeOfText(form.scope).length === 0 ? <span className="sa-ck-scope-warn" role="alert">
          <span className="warn-item"><Icon name="alert" size={14} /><span>{pt(t, 'ck.range.emptyScope')}</span></span>
          <label className="sa-check"><input type="checkbox" checked={wholeRepo}
            onChange={event => setWholeRepo(event.target.checked)} />{pt(t, 'ck.range.wholeRepoConfirm')}</label>
        </span> : null}</div>
      <label className="sa-field"><span className="sa-field-head">{pt(t, 'ck.range.env')}</span>
        <Input value={form.env} onChange={event => setForm({ ...form, env: event.target.value })} /></label>
      <label className="sa-field"><span className="sa-field-head">{pt(t, 'ck.range.mode')}</span>
        <Select value={form.mode} onChange={value => setForm({ ...form, mode: value })}
          options={[{ value: 'loop', label: pt(t, 'ck.mode.loop') }, { value: 'delivery', label: pt(t, 'ck.mode.delivery') }]} /></label>
      <label className="sa-field"><span className="sa-field-head">{pt(t, 'ck.range.maxRounds')}</span>
        <Input type="number" min="1" value={form.maxRounds} onChange={event => setForm({ ...form, maxRounds: event.target.value })} /></label>
      <label className="sa-field"><span className="sa-field-head">{pt(t, 'ck.range.maxTickets')}</span>
        <Input type="number" min="1" value={form.maxTickets} onChange={event => setForm({ ...form, maxTickets: event.target.value })} /></label>
    </div>
  </Modal>
}

function NewGoalModal({ open, onClose, onStarted, goal }) {
  const { t, call, notify } = usePanel()
  const panel = usePanelData()
  const repos = panelRepos(panel.data)
  const defaultRepo = panelDefaultRepo(panel.data) ?? repos[0]?.id ?? ''
  const octo = panel.data?.config?.octo
  const watchedChats = Array.isArray(octo?.watchChatIds)
    ? octo.watchChatIds.filter(id => typeof id === 'string' && id.trim()) : []
  const chatRepos = octo?.chatRepos && typeof octo.chatRepos === 'object' ? octo.chatRepos : {}
  const chatTitles = octo?.chatTitles && typeof octo.chatTitles === 'object' ? octo.chatTitles : {}
  const chatOptionsFor = repo => watchedChats.filter(id => chatRepos[id] === repo)
  const chatLabel = id => chatTitles[id] ? `${chatTitles[id]}（${id}）` : id
  const defaultChatFor = repo => {
    const ids = chatOptionsFor(repo)
    return ids.length === 1 ? ids[0] : ''
  }
  const envs = [...new Set([...repos.map(repo => repo.env).filter(Boolean), 'UAT', 'PRE', 'PROD'])]
  const blank = useCallback(() => ({
    title: goal ? titleOf(goal) ?? '' : '',
    repo: goal?.repo ?? defaultRepo,
    chatId: goal
      ? (goal.chatId && chatOptionsFor(goal.repo ?? defaultRepo).includes(goal.chatId) ? goal.chatId : defaultChatFor(goal.repo ?? defaultRepo))
      : defaultChatFor(defaultRepo),
    env: goal?.env ?? 'UAT',
    scope: goal ? scopeTextOf(goal) : '',
    mode: goal?.mode === 'delivery' ? 'delivery' : 'loop',
    maxRounds: maxRoundsOf(goal) || 5,
    maxTickets: maxTicketsOf(goal) || 8,
    acceptanceOnly: false, taskMap: '', expectedBody: '', planWithAgent:false, authorizeChanges:false, uat: false, remaining: false, uatIds: '', uatData: '',
    autonomy: false,
  }), [goal, defaultRepo, octo])
  const [form, setForm] = useState(blank)
  const [draft, setDraft] = useState(undefined)
  const [failure, setFailure] = useState(undefined)
  const draftKeyRef = useRef('')
  useEffect(() => {
    if (open) {
      setForm(blank())
      setDraft(undefined)
      setFailure(undefined)
      draftKeyRef.current = `draft_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
    }
  }, [open, blank])
  const localUat = form.env.trim().toLowerCase() === 'uat' && form.mode === 'loop'
  const uatPermissions = localUat && form.uat ? {
    enabled: true, environment: 'uat',
    acIds: [...new Set(form.uatIds.trim().toUpperCase().split(/[,，\s]+/).filter(Boolean))],
    accountRefs: [], testDataRef: form.uatData.trim() || 'snapshot',
    allowedActions: ['read-only-verification'],
  } : null
  const payload = () => ({
    ...(localUat && form.planWithAgent?{planWithAgent:true,authorizeChanges:form.authorizeChanges===true}:localUat && form.expectedBody?{expectedBody:form.expectedBody,authorizeChanges:form.authorizeChanges===true}:{}),
    objective: form.title.trim(),
    repo: form.repo,
    env: localUat ? 'uat' : form.env.trim(),
    ...(uatPermissions ? { uatPermissions, acceptanceOnly: form.acceptanceOnly } : {}),
    scope: scopeOfText(form.scope),
    mode: form.mode,
    maxRounds: Number(form.maxRounds) || undefined,
    maxTickets: Number(form.maxTickets) || undefined,
    autonomy: form.autonomy === true,
    chatId: form.chatId || '',
    draftKey: draftKeyRef.current,
    // §13.3: 「沿用范围建新目标」 — the card must say whose scope this is, or «证据可参考原目标» points nowhere.
    ...(goal?.id ? { from: goal.id } : {}),
  })
  const makeDraft = useAction(async () => {
    const body = payload()
    if (localUat && form.taskMap.trim()) {
      try {
        const sourceTask = JSON.parse(form.taskMap)
        if (!sourceTask?.taskId || !Array.isArray(sourceTask.slices)) throw Error('taskId / slices')
        Object.assign(body, { sourceTask, remainingOnly: form.acceptanceOnly && form.remaining })
      } catch (error) { setFailure(error); return false }
    }
    if (uatPermissions) {
      const { acIds, testDataRef } = uatPermissions
      if ((form.remaining && !form.taskMap.trim()) || (!acIds.length && !(form.acceptanceOnly && form.taskMap.trim() && form.remaining)) || acIds.some(id => !/^AC-[A-Z0-9_-]+$/.test(id))
        || !/^[\p{L}\p{N}_-][\p{L}\p{N}_./-]{0,199}$/u.test(testDataRef) || testDataRef.includes('..')
        || /eyJ[\w-]{10,}\.|cookie|bearer|authorization|password|secret|token|private[-_]?key|api[-_]?key|密码|密钥/i.test(testDataRef)) {
        setFailure(new Error(pt(t, 'ck.new.uatInvalid')))
        return false
      }
    }
    if (body.objective.length < 2 || !body.repo) { setFailure(new Error(pt(t, 'ck.new.required'))); return false }
    try {
      const result = await call('POST engine/goals/draft', { body })
      setDraft(result?.draft ?? result)
      setFailure(undefined)
    } catch (error) { setFailure(error); return false }
    return true
  })
  const start = useAction(async () => {
    try {
      const result = await call('POST engine/goals', { body: { draft } })
      const id = result?.goal?.id ?? result?.id ?? ''
      notify(pt(t, 'ck.new.started', { id: id || '—' }))
      onStarted?.(id)
      onClose()
    } catch (error) { setFailure(error); return false }
    return true
  })
  const preflight = draft?.preflight
  const methodInfo = draft?.method
  const preflightBlockers = Array.isArray(preflight?.blockers) ? preflight.blockers : []
  const methodEnforceBlocked = Boolean(draft?.mode !== 'delivery' && methodInfo?.mode === 'enforce'
    && preflightBlockers.includes('method-spec'))
  const riskBlocked = Boolean(draft?.autonomy && preflightBlockers.includes('method-risk'))
  const methodShadowWarn = (preflight?.checks ?? []).some(check => check.id === 'method-spec' && check.state === 'warn')
  const uatBlocked = preflightBlockers.some(id => id === 'uat' || id.startsWith('uat-'))
  const preflightBlocked = Boolean(uatBlocked || (draft?.autonomy && preflightBlockers.length) || methodEnforceBlocked)
  const goalLocal = draft?.goalLocal === true
  const deliveryNoScope = draft?.mode === 'delivery' && !(Array.isArray(draft?.scope) && draft.scope.length)
    && Boolean(draft?.spec) && draft.spec.level !== 'none' && !draft.spec.error
  const hideRepoTable = deliveryNoScope || goalLocal
  return <Modal open={open} onClose={onClose} title={pt(t, 'ck.new.title')}
    description={pt(t, 'ck.new.kicker')}
    footer={draft ? <>
      <Button variant="ghost" onClick={() => setDraft(undefined)}>{pt(t, 'ck.new.back')}</Button>
      <Button variant="primary" disabled={start.busy || preflightBlocked} onClick={() => { void start.run() }}>{pt(t, 'ck.new.start')}</Button>
    </> : <>
      <Button variant="ghost" onClick={onClose}>{t('cancel')}</Button>
      <Button variant="primary" disabled={makeDraft.busy} onClick={() => { void makeDraft.run() }}>
        {makeDraft.busy ? pt(t, 'ck.new.drafting') : pt(t, 'ck.new.draft')}</Button>
    </>}>
    {draft ? <div className="sa-ck-draft confirm-card">
      <div className="confirm-head">
        <span className="chip info">{pt(t, 'ck.new.drafted')}</span>
        {/* The prototype's confirm head says where the card went and when. Ours has not been sent to a group, so it says
            exactly that instead of inventing a channel. */}
        <span className="confirm-time">{pt(t, 'ck.new.notSent')}</span>
      </div>
      <h2>{draft.objective}</h2>
      <div className="confirm-grid">
        <div><span>{pt(t, 'ck.new.repo')}</span><b>{repos.find(item => item.id === draft.repo)?.name ?? draft.repo ?? '—'}</b><small>{draft.env}</small></div>
        <div><span>{pt(t, 'ck.new.notify')}</span><b>{draft.chatId ? chatLabel(draft.chatId) : pt(t, 'ck.new.notifyNone')}</b>
          <small>{draft.chatId ? pt(t, 'ck.new.notifyHint') : pt(t, 'ck.notify.unbound')}</small></div>
        <div><span>{pt(t, 'ck.new.mode')}</span><b>{pt(t, draft.mode === 'delivery' ? 'ck.mode.delivery' : 'ck.mode.loop')}</b>
          <small>{goalLocal ? pt(t, 'ck.new.goalLocalBasis') : deliveryNoScope ? pt(t, 'ck.new.deliveryBasis') : pt(t, 'ck.new.level', { level: draft.spec?.level ?? '—' })}</small></div>
        {/* §13.6 必含「UC 名称与 AC 摘要」: an id alone does not tell the group what it is agreeing to. */}
        <div className="wide"><span>{pt(t, 'ck.new.scope')}</span>
          {goalLocal
            ? <><b>{pt(t, 'ck.new.goalLocalScope')}</b><small>{pt(t, 'ck.new.goalLocalBasis')}</small></>
            : deliveryNoScope
            ? <><b>{pt(t, 'ck.new.scopeDelivery')}</b><small>{pt(t, 'ck.new.deliveryBasis')}</small></>
            : Array.isArray(draft.scope) && draft.scope.length
            ? <ul className="sa-ck-list">{draft.scope.map((entry, index) => {
              const uc = String(typeof entry === 'string' ? entry : entry?.uc ?? '')
              const titled = (draft.report?.ucs ?? []).find(item => String(item?.uc ?? '').toLowerCase() === uc.toLowerCase())
              return <li key={`${uc}-${index}`}>{uc}{titled?.title ? ` · ${titled.title}` : ''}
                {Number(titled?.acCount ?? 0) > 0 ? ` · ${pt(t, 'ck.new.acsCount', { count: titled.acCount })}` : ''}</li>
            })}</ul>
            : <b>{pt(t, 'ck.scopeNone')}</b>}
          {draft.scopeMatch?.auto ? <small className="sa-ck-scope-match">{draft.scopeMatch.hits?.length
            ? pt(t, 'ck.new.scopeMatch', { hits: draft.scopeMatch.hits.map(hit => `${hit.uc}${hit.title ? ` ${hit.title}` : ''}${hit.terms?.length ? `（${hit.terms.join(' / ')}）` : ''}`).join('；') })
            : pt(t, 'ck.new.scopeMatchDelivery')}</small> : null}
        </div>
        <div className="wide"><span>{pt(t, 'ck.new.spec')}</span>
          {hideRepoTable
            ? <small>{pt(t, goalLocal ? 'ck.new.goalLocalBasis' : 'ck.new.deliveryBasis')}</small>
            : draft.spec?.specsPath
              ? <code>{draft.spec.specsPath} · {draft.spec.acCount ?? 0} AC</code>
              : <small>{pt(t, 'ck.new.specNone')}</small>}
        </div>
        {methodInfo ? <div><span>{pt(t, 'ck.new.method')}</span>
          <b>{methodInfo.profile} · {pt(t, methodInfo.mode === 'shadow' ? 'ck.new.methodModeShadow' : 'ck.new.methodModeEnforce')}</b>
          <small>{pt(t, 'ck.new.risk', { risk: methodInfo.risk ?? draft.risk ?? 'L' })}{methodInfo.digest
            ? ` · ${pt(t, 'ck.new.methodDigest', { digest: String(methodInfo.digest).slice(0, 12) })}` : ''}{methodInfo.allowHighRisk ? ` · ${pt(t, 'ck.new.allowHighRisk')}` : ''}</small>
        </div> : null}
        {(draft.compliance?.baseline?.specId || draft.specs?.[0]?.specId) ? <div className="wide" data-compliance-baseline="true">
          <span>{pt(t, 'ck.compliance.baseline')}</span>
          {(() => {
            const base = draft.compliance?.baseline ?? draft.specs?.[0] ?? {}
            return <code>{pt(t, 'ck.compliance.baselineLine', { specId: base.specId ?? '—', version: base.version ?? '—',
              status: base.status ?? '—', risk: base.risk ?? methodInfo?.risk ?? draft.risk ?? '—',
              profile: base.methodProfile ?? methodInfo?.profile ?? '—' })}</code>
          })()}
        </div> : null}
        {Array.isArray(draft.specs) ? <div className="wide"><span>{pt(t, 'ck.new.specs')}</span>
          {draft.specs.length
            ? <ul className="sa-ck-list">{draft.specs.map((item, index) => <li key={`${item?.specId || item?.path || 'spec'}-${index}`}>
              {pt(t, 'ck.new.specRow', { path: item?.path || item?.specId || '—', version: item?.version || '—',
                status: item?.status || '—', risk: item?.risk || 'L' })}</li>)}</ul>
            : <small>{pt(t, 'ck.new.specsNone')}</small>}
        </div> : null}
        {Array.isArray(draft.scenarios) && draft.scenarios.length ? <div className="wide"><span>{pt(t, 'ck.new.scenarios')}</span>
          <ul className="sa-ck-list">{draft.scenarios.slice(0, 12).map((item, index) => <li key={`${item?.id}-${index}`}>
            <span className="sa-mono">{item?.id}</span>
            {item?.kind ? <span className={`chip ${item.kind === 'H' ? 'info' : item.kind === 'E' ? 'warn' : 'success'}`}
              title={pt(t, `ck.kind.${item.kind}`)}>{item.kind}</span> : null}
            {item?.title ? ` ${item.title}` : ''}
            {item?.evidence ? <span className="sa-hint"> · {pt(t, 'ck.compliance.scenario.evidence', { evidence: item.evidence })}</span> : null}
          </li>)}</ul>
          {draft.scenarios.length > 12
            ? <small>{pt(t, 'ck.new.scenariosMore', { count: draft.scenarios.length })}</small> : null}
        </div> : null}
        {Array.isArray(draft.checks) ? <div className="wide"><span>{pt(t, 'ck.new.checks')}</span>
          {draft.checks.length
            ? <ul className="sa-ck-list">{draft.checks.map((item, index) => <li key={item?.id ?? index}>
              <b>{item?.title || item?.id}</b>{item?.description ? ` · ${item.description}` : ''}
              {(item?.check || item?.command) ? <span className="sa-mono"> {item.check ?? item.command}</span> : null}</li>)}</ul>
            : <small>{pt(t, 'ck.new.checksNone')}</small>}
        </div> : null}
        {Array.isArray(draft.pending) ? <div className="wide"><span>{pt(t, 'ck.new.pending')}</span>
          {draft.pending.length
            ? <div className="warn-box">{draft.pending.map((item, index) => <div key={index} className="warn-item">
              <Icon name="alert" size={14} /><span>{String(item)}</span></div>)}</div>
            : <small>{pt(t, 'ck.new.pendingNone')}</small>}
        </div> : null}
        {/* §13.6: the card must carry the completion conditions — the group confirms what "done" means before work starts,
            not just the caps. The draft already froze them (`doneWhen`), so the card reads them instead of re-deriving. */}
        {Array.isArray(draft.doneWhen) && draft.doneWhen.length
          ? <div className="wide"><span>{pt(t, 'ck.new.conditions')}</span>
            <ul className="sa-ck-list">{draft.doneWhen.filter(item => item?.state !== 'unknown').map(item => <li key={item?.id ?? item?.label}>
              {item?.label ?? item?.title ?? item?.id}{item?.detail ? ` · ${item.detail}` : ''}</li>)}
              {goalLocal ? <li>{pt(t, 'ck.new.goalLocalBasis')}</li>
                : draft.mode === 'delivery' ? <li>{pt(t, 'ck.new.deliveryBasis')}</li> : null}</ul>
          </div> : null}
        {!goalLocal && draft.spec?.error ? <div className="wide"><span>{pt(t, 'ck.new.specError')}</span>
          <small>{draft.spec.error.file}:{draft.spec.error.line} {draft.spec.error.message}</small></div> : null}
        {Array.isArray(draft.conflicts) && draft.conflicts.length
          ? <div className="wide"><span>{pt(t, 'ck.new.conflicts')}</span>
            <ul className="sa-ck-list">{draft.conflicts.map((item, index) => <li key={index}>{typeof item === 'string' ? item : item?.objective ?? item?.message ?? JSON.stringify(item)}</li>)}</ul>
          </div> : null}
        {!goalLocal && (draft.spec?.error || (draft.spec && draft.spec.level !== 'complete'))
          ? <div className="wide"><div className="sa-hint sa-ck-bootstrap">{pt(t, 'ck.new.bootstrap')}</div></div>
          : null}
        {Array.isArray(draft.spec?.gaps) && draft.spec.gaps.length
          ? <div className="wide"><span>{pt(t, 'ck.new.gaps')}</span>
            {/* §13.6: gaps are the prototype's warning list, not a neutral bullet list. */}
            <div className="warn-box">{draft.spec.gaps.map((item, index) => <div key={index} className="warn-item">
              <Icon name="alert" size={14} /><span>{typeof item === 'string' ? item : item?.message ?? JSON.stringify(item)}</span>
            </div>)}</div>
          </div> : null}
      </div>
      {draft.from ? <p className="sa-hint sa-ck-reuse">{pt(t, 'ck.new.from', { id: String(draft.from) })}</p> : null}
      {!hideRepoTable && Array.isArray(draft.acs) && draft.acs.length
        ? <div className="sa-ck-draft-acs">
          {/* The prototype heads its spec table with an `ac-summary` (source chip + counts) over a `sac-table`. */}
          <div className="ac-summary">
            {draft.spec?.specsPath ? <span className="chip outline"><span className="sa-mono">{draft.spec.specsPath}</span></span> : null}
            <span className="acs-label">{pt(t, 'ck.new.acsTotal', { count: draft.acs.length })}</span>
          </div>
          {/* The table is the whole spec; the scope freezes a subset. Without this line「范围 3 条 AC」above eight
              unmarked rows read as if all eight were in the goal (§13.6 counts stay the table's counts). */}
          <div className="sa-hint">{pt(t, 'ck.new.acScopeHint')}</div>
        <div className="ac-table sac-table">
            {['单测', '契约', 'UAT', '人工'].map(type => {
              const rows = draft.acs.filter(ac => ac.type === type)
              if (!rows.length) return null
              return <React.Fragment key={type}>
                <div className="ac-group-head">{type}<span>{pt(t, 'ck.new.acsCount', { count: rows.length })}</span></div>
                {rows.map(ac => <div key={ac.id} className="ac-row">
                  <span className="ac-id">{ac.id}</span>
                  <span className="ac-main"><span className="ac-title">{ac.title}</span></span>
                  <span className="ac-status">{ac.kind ? <span className="chip outline"
                    title={pt(t, `ck.kind.${ac.kind}`)}>{ac.kind}</span> : null}
                    <span className="chip muted">{type}</span>
                    <span className={`chip ${ac.inScope ? 'outline' : 'muted'}`}
                      title={pt(t, ac.inScope ? 'ck.new.acInScope' : 'ck.new.acOutScope')}>{pt(t, ac.inScope ? 'ck.new.acInScope' : 'ck.new.acOutScope')}</span></span>
                </div>)}
              </React.Fragment>
            })}
          </div></div>
        : null}
      {!hideRepoTable && draft.acs && draft.spec?.acCount > draft.acs.length
        ? <div className="sa-hint">{pt(t, 'ck.new.acsMore', { count: draft.spec.acCount })}</div> : null}
      {/* §5.3: a person judges whether the drafted table is enough. Give them the material (coverage, type mix, how much
          a human must confirm) instead of asking them to count rows; no verdict is invented here. */}
      {!hideRepoTable && draft.report
        ? <div className="draft-report confirm-report">
          <span className="report-line"><b>{pt(t, 'ck.new.reportTitle')}</b></span>
          <span className="report-line">{pt(t, 'ck.new.reportUcs', { count: draft.report.ucs?.length ?? 0 })}</span>
          <span className="report-line">{pt(t, 'ck.new.reportTypes', { types: Object.entries(draft.report.byType ?? {}).map(([type, count]) => `${type} ${count}`).join(' · ') || '—' })}</span>
          <span className="report-line">{pt(t, 'ck.new.reportManual', { count: draft.report.scopedManualCount ?? draft.report.manualCount ?? 0 })}</span>
        </div>
        : null}
      <div className={`sa-ck-autonomy-card ${draft.autonomy ? 'is-on' : 'is-off'}`} data-autonomy={draft.autonomy ? 'on' : 'off'}>
        <span className="sa-ck-evidence-title">{pt(t, 'ck.autonomy.title')}</span>
        <Tag tone={draft.autonomy ? 'info' : 'quiet'}>{pt(t, draft.autonomy ? 'ck.autonomy.on' : 'ck.autonomy.off')}</Tag>
        <span className="sa-hint">{pt(t, draft.autonomy ? 'ck.autonomy.hintOn' : 'ck.autonomy.hintOff')}</span>
      </div>
      {draft.acceptanceOnly && <strong>{pt(t, 'ck.new.acceptOnly')}</strong>}
      {draft.reused?.length > 0 && <p>{pt(t,'ck.new.reused')} · {draft.reused.join(', ')}</p>}
      {draft.sourceTask && <pre>{JSON.stringify(draft.sourceTask, null, 2)}</pre>}
      {draft.plan?.session && <div className="sa-field-wide" data-field="session-confirm">
        <strong>{draft.plan.session.credential} · UAT · {new Date(draft.plan.session.expires).toLocaleString()}</strong>
        <ul>{draft.plan.session.uploads.map(file=><li key={file.path}>{file.method} {file.path} · {file.name}</li>)}</ul>
        <code>{draft.plan.session.binding.slice(0,16)}</code>
      </div>}
      {draft.plan?.proposal && <div className="sa-field-wide">
        <strong>{draft.plan.proposal.model}</strong>
        <ul>{draft.plan.proposal.sources.map(s=><li key={s.id}>#{s.id} · {s.ref} · {s.digest.slice(0,12)}</li>)}</ul>
        <ol>{draft.plan.checks.map(c=><li key={c.index}>{c.condition} · {c.method} {c.path} · {c.evidence.join(' + ')} · {c.sources.map(i=>'#'+i).join(', ')}</li>)}</ol>
      </div>}
      {draft.plan && <div className="sa-field-wide">{draft.plan.nodes.map(n=>n.id).join(' → ')} · {draft.plan.budget} Agent · {draft.candidate||draft.plan.digest}</div>}
      {draft.uatPermissions?.enabled && <div className="sa-field-wide" data-field="uat-confirm">
        <b>{pt(t, 'ck.new.uat')}</b>
        <p>{pt(t, 'ck.new.uatRoles')}</p>
        <p>{draft.uatPermissions.acIds.join(', ')} · {draft.uatPermissions.testDataRef}</p>
      </div>}
      {preflight && (draft.autonomy || methodInfo || draft.uatPermissions) ? <div className="sa-preflight" aria-label={pt(t, 'ck.new.preflight')}>
        <span className="sa-ck-evidence-title">{pt(t, 'ck.new.preflight')}</span>
        {(preflight.checks ?? []).map(check => <div key={check.id} className={`sa-preflight-row is-${check.state}`} data-state={check.state}>
          <Icon name={check.state === 'ok' ? 'check' : 'alert'} size={14} /><span>{check.text}</span>
        </div>)}
      </div> : null}
      {methodEnforceBlocked && draft?.mode !== 'delivery'
        ? <p className="sa-error sa-field-wide" role="alert">{pt(t, 'ck.new.methodBlocked')}</p> : null}
      {riskBlocked
        ? <p className="sa-error sa-field-wide" role="alert">{pt(t, 'ck.new.riskBlocked')}</p> : null}
      {methodShadowWarn
        ? <div className="warn-box" role="status" data-shadow="true"><div className="warn-item">
          <Icon name="alert" size={14} /><span>{pt(t, 'ck.new.methodShadow')}</span></div></div> : null}
      {preflightBlocked && !methodEnforceBlocked && !riskBlocked
        ? <p className="sa-error sa-field-wide" role="alert">{pt(t, uatBlocked ? 'ck.new.uatBlocked' : 'ck.new.preflightBlocked')}</p> : null}
      {failure ? <p className="sa-error sa-field-wide" role="alert">{errorTextOf(failure)}</p> : null}
      <div className="confirm-foot">{pt(t, 'ck.new.caps', {
        rounds: Math.min(draft.maxRounds ?? 5, draft.auto?.plan?.maxRounds ?? Infinity),
        tickets: Math.min(draft.maxTickets ?? 8, draft.auto?.plan?.maxTickets ?? Infinity) })}
      </div>
      {draft.auto
        ? <div className="confirm-auto sa-hint">{pt(t, 'ck.new.auto', {
          merge: pt(t, draft.auto.merge ? 'ck.new.autoMergeOn' : 'ck.new.autoMergeOff'),
          acceptance: pt(t, draft.auto.acceptance === 'pr-ready' ? 'ck.new.mrReady' : draft.auto.acceptance === 'merged' ? 'ck.new.autoMerged' : 'ck.new.autoDeployed') })}</div>
        : null}
    </div> : <div className="sa-field-grid">
      <label className="sa-field sa-field-wide"><span className="sa-field-head">{pt(t, 'ck.new.objective')}</span>
        <textarea className="sa-textarea" rows={2} maxLength={500} value={form.title}
          placeholder={pt(t, 'ck.new.objectivePlaceholder')} onChange={event => setForm({ ...form, title: event.target.value })} /></label>
      <label className="sa-field"><span className="sa-field-head">{pt(t, 'ck.new.repo')}</span>
        <Select value={form.repo} onChange={value => setForm({ ...form, repo: value,
          acceptanceOnly: false, taskMap: '', expectedBody: '', planWithAgent:false, authorizeChanges:false, uat: false, remaining: false, uatIds: '', uatData: '',
          chatId: chatOptionsFor(value).includes(form.chatId) ? form.chatId : defaultChatFor(value) })}
          options={repos.map(repo => ({ value: repo.id, label: repo.name ?? repo.id }))} /></label>
        <label className="sa-field sa-field-wide"><span className="sa-field-head">{pt(t, 'ck.new.notify')}</span>
          <Select value={form.chatId} onChange={value => setForm({ ...form, chatId: value })}
            options={[{ value: '', label: pt(t, 'ck.new.notifyNone') },
              ...chatOptionsFor(form.repo).map(id => ({ value: id, label: chatLabel(id) }))]} />
          <small>{chatOptionsFor(form.repo).length
            ? pt(t, 'ck.new.notifyHint') : pt(t, 'ck.new.notifyNoChat')}</small></label>
      <label className="sa-field"><span className="sa-field-head">{pt(t, 'ck.new.env')}</span>
        <Select value={form.env} onChange={value => setForm({ ...form, env: value, uat: false, remaining: false })}
          options={envs.map(env => ({ value: env, label: env }))} /></label>
      <label className="sa-field sa-field-wide"><span className="sa-field-head">{pt(t, 'ck.new.scope')}</span>
        <textarea className="sa-textarea" rows={2} value={form.scope} onChange={event => setForm({ ...form, scope: event.target.value })} />
        <small>{pt(t, form.mode === 'delivery' ? 'ck.new.scopeHintDelivery' : 'ck.new.scopeHint')}</small></label>
      <label className="sa-field"><span className="sa-field-head">{pt(t, 'ck.new.mode')}</span>
        <Select value={form.mode} onChange={value => setForm({ ...form, mode: value, uat: false, remaining: false })}
          options={[{ value: 'loop', label: pt(t, 'ck.mode.loop') }, { value: 'delivery', label: pt(t, 'ck.mode.delivery') }]} /></label>
      <label className="sa-field"><span className="sa-field-head">{pt(t, 'ck.new.maxRounds')}</span>
        <Input type="number" min="1" value={form.maxRounds} onChange={event => setForm({ ...form, maxRounds: event.target.value })} /></label>
      <label className="sa-field"><span className="sa-field-head">{pt(t, 'ck.new.maxTickets')}</span>
        <Input type="number" min="1" value={form.maxTickets} onChange={event => setForm({ ...form, maxTickets: event.target.value })} /></label>
      {localUat && <label className="sa-check sa-field-wide"><input type="checkbox" checked={!!form.planWithAgent} onChange={e=>setForm({...form,planWithAgent:e.target.checked,authorizeChanges:false})}/>{pt(t,'ck.new.planner')}</label>}
      {localUat && (form.planWithAgent||form.expectedBody) && <label className="sa-check sa-field-wide"><input type="checkbox" checked={!!form.authorizeChanges} onChange={e=>setForm({...form,authorizeChanges:e.target.checked})}/>{pt(t,'ck.new.changes')}</label>}
      {localUat && !form.planWithAgent && <label className="sa-field sa-field-wide">{pt(t,'ck.new.responseOnly')}
        <input className="sa-input" data-field="expected-body" value={form.expectedBody||''} maxLength={128}
          onChange={e=>setForm({...form,expectedBody:e.target.value})}/></label>}
      {localUat && <>
        <label className="sa-check sa-field-wide">
          <input data-field="uat-enable" type="checkbox" checked={form.uat}
            onChange={event => setForm({ ...form, uat: event.target.checked, remaining: false })} />
          <span><b>{pt(t, 'ck.new.uat')}</b> <small>{pt(t, 'ck.new.uatRoles')}</small></span>
        </label>
        {form.uat && form.acceptanceOnly && <>
          <label className="sa-check sa-field-wide"><input type="checkbox" data-field="remaining-only" checked={form.remaining}
            onChange={e => setForm({...form, remaining:e.target.checked})} />{pt(t,'ck.new.remaining')}</label>
        </>}
        <label className="sa-field sa-field-wide">{pt(t, 'ck.new.taskMap')}
          <textarea className="sa-input" data-field="source-task" value={form.taskMap}
            placeholder='{"taskId":"issue/42","revision":"1","digest":"sha256","slices":[{"id":"A","uc":"UC-...","acIds":["AC-..."]}]}'
            onChange={event => setForm({ ...form, taskMap: event.target.value })} /></label>
        {form.uat && <>
          <label className="sa-check sa-field-wide"><input type="checkbox" data-field="acceptance-only" checked={form.acceptanceOnly}
            onChange={event => setForm({ ...form, remaining:false, acceptanceOnly: event.target.checked })} />{pt(t, 'ck.new.acceptOnly')}</label>
          <label className="sa-field"><span className="sa-field-head">{pt(t, 'ck.new.uatIds')}</span>
            <input className="sa-input" data-field="uat-ids" autoComplete="off" value={form.uatIds}
              onChange={event => setForm({ ...form, uatIds: event.target.value })} /></label>
          <label className="sa-field"><span className="sa-field-head">{pt(t, 'ck.new.uatData')}</span>
            <input className="sa-input" data-field="uat-data" autoComplete="off" maxLength={200} value={form.uatData}
              onChange={event => setForm({ ...form, uatData: event.target.value })} /></label>
        </>}
      </>}
      <label className="sa-check sa-field-wide">
        <input type="checkbox" data-field="autonomy" checked={form.autonomy === true}
          onChange={event => setForm({ ...form, autonomy: event.target.checked })} />
        <span><b>{pt(t, 'ck.new.autonomy')}</b> <small>{pt(t, 'ck.new.autonomyHint')}</small></span>
      </label>
      {failure ? <p className="sa-error sa-field-wide" role="alert">{errorTextOf(failure)}</p> : null}
    </div>}
  </Modal>
}

/** ApiError already carries a translated message; a locally built validation Error does not. */
const errorTextOf = error => String(error?.message ?? error ?? '')

/** AC-FIX-LAYOUT-02: the queue drawer is a shell-level overlay hosted by PanelShell, so opening it from any tab
 *  leaves the page route untouched. It owns focus/Esc handling and returns focus to the header trigger on close. */
export function QueueDrawer({ route, onClose }) {
  const { t } = usePanel()
  const panelRef = useRef(undefined)
  // Navigating to a Ticket (route.id) unmounts the overlay: focus belongs to the destination, not the trigger.
  const routeRef = useRef(route)
  routeRef.current = route
  const shouldRestore = useCallback(() => !routeRef.current?.id, [])
  useDialogKeys(true, onClose, panelRef, '.sa-head-tools button[aria-pressed]', shouldRestore)
  return <div className="sa-ck-drawer sa-proto" role="presentation">
    <div className="sa-ck-drawer-mask" aria-hidden="true" onClick={onClose} />
    <div ref={panelRef} tabIndex={-1} className="sa-ck-drawer-panel sa-queue-drawer" role="dialog" aria-modal="true"
      aria-label={pt(t, 'ck.queue.title')}>
      <div className="sa-ck-drawer-head drawer-head">
        <h2 className="sa-section-title drawer-title">{pt(t, 'ck.queue.title')}</h2>
        <IconButton className="icon-btn" icon={<Icon name="close" size={16} />} label={pt(t, 'ck.queue.close')} onClick={onClose} />
      </div>
      <div className="sa-ck-drawer-body drawer-body"><ExecutionQueuePage route={route} /></div>
    </div>
  </div>
}

function TicketDrawer({ id, goal, run, onClose }) {
  const { t } = usePanel()
  return <div className="sa-ck-drawer sa-proto" role="presentation">
    <div className="sa-ck-drawer-mask" aria-hidden="true" onClick={onClose} />
    <div className="sa-ck-drawer-panel sa-ticket-drawer" role="dialog" aria-modal="true" aria-label={pt(t, 'ck.tickets.title')}>
      <div className="sa-ck-drawer-head drawer-head">
        <span className="sa-mono drawer-title">{id}</span>
        <IconButton className="icon-btn" icon={<Icon name="close" size={16} />} label={pt(t, 'ck.ticket.close')} onClick={onClose} />
      </div>
      <div className="sa-ck-drawer-body drawer-body"><TicketDetail key={id} id={id} page="cockpit" focusRun={run} /></div>
    </div>
  </div>
}

/** §5.3 bootstrapping has its own page in the prototype (`renderSpecBootBody`): the four steps, what the group is
 *  confirming, and the two things a person can do — not a one-line warning. The step states are derived from what the
 *  goal actually has: a draft ticket in the queue is step 1 done, everything after it is still ahead. */
function SpecBootSheet({ goal, queue, busy, actions, onOpenTicket }) {
  const { t } = usePanel()
  const spec = goal.specs ?? {}
  const tickets = phaseLaneTickets(goal, queue)
  const drafted = tickets.find(ticket => /起草用例规格|方法初始化/.test(ticket.title ?? ''))
  // The scope usually names a UC and lets the table supply the AC; only a hand-written AC range fills the ids directly.
  const scopeIds = Array.isArray(goal.scope) ? goal.scope.flatMap(item => item?.acIds ?? []) : []
  const tableAcs = Array.isArray(goal.specs?.acs) ? goal.specs.acs : []
  const acs = tableAcs.length ? tableAcs : scopeIds.map(id => ({ id, title: '', type: '' }))
  const ucs = Array.isArray(goal.scope) ? goal.scope.map(item => item?.uc).filter(Boolean) : []
  // §13.6「收到」is the acknowledgment the second step waits for; without it the step sat at 进行中 forever.
  const acked = Boolean(goal.ackedAt)
  // §13.3: the step that waits for the merge is decided by the projection's `specs.state` (`ok` = the table parsed and is
  // being judged), not by a hardcoded「还没合入」. The window between the merge landing and the next tick is real: the
  // sheet kept saying「待合入」over a table the goal already counted.
  const merged = spec.state === 'ok'
  const steps = [
    { key: 'draft', state: drafted ? 'done' : 'doing',
      detail: drafted ? `${drafted.id} · ${drafted.bot ?? pt(t, 'ck.boot.worker')}` : pt(t, 'ck.boot.stepDraftHint') },
    { key: 'group', state: acked ? 'done' : drafted ? 'doing' : 'todo',
      detail: acked ? pt(t, 'ck.boot.stepGroupDone') : pt(t, 'ck.boot.stepGroupHint') },
    { key: 'merge', state: merged ? 'done' : 'todo',
      detail: merged ? pt(t, 'ck.boot.stepMergeDone', { path: spec.path || pt(t, 'ck.boot.pathUnknown'),
        digest: String(spec.digest ?? '').slice(0, 7) || '—' }) : pt(t, 'ck.boot.stepMergeHint') },
    { key: 'loop', state: 'todo', detail: pt(t, 'ck.boot.stepLoopHint') },
  ]
  return <div className="sa-ck-spec-sheet spec-sheet">
    <div className="spec-head">
      <span className="sa-tag sa-tag-info chip info">{pt(t, 'ck.boot.title')}</span>
      <span className="spec-head-right">{spec.path || pt(t, 'ck.boot.pathUnknown')}</span>
    </div>
    <h2 className="spec-title">{pt(t, 'ck.boot.headline')}</h2>
    <p className="spec-lede">{pt(t, 'ck.boot.lede', { scope: ucs.length ? ucs.join('、') : pt(t, 'ck.boot.scopeUnknown') })}</p>
    <div className="spec-steps">
      {steps.map((step, index) => <div key={step.key} className={`spec-step is-${step.state}`}>
        <span className="spec-step-no">{index + 1}</span>
        <span className="spec-step-body"><b>{pt(t, `ck.boot.step.${step.key}`)}</b><small>
          {step.key === 'draft' && drafted
            ? <>
              <button type="button" className="link-btn sa-ck-boot-ticket"
                onClick={() => onOpenTicket?.(drafted.id)}>{pt(t, 'ck.tickets.open', { id: drafted.id })}</button>
              <span>{` · ${drafted.bot ?? pt(t, 'ck.boot.worker')}`}</span>
            </>
            : step.detail}
        </small></span>
      </div>)}
    </div>
    {acs.length ? <div className="spec-ac">
      <div className="spec-ac-head"><b>{pt(t, 'ck.boot.psTitle', { count: acs.length })}</b>
        {/* §13.6 asks the card for the AC the group is about to confirm; the prototype caps the table at twelve. Saying
            how many are left off keeps the count honest instead of letting the list look complete. */}
        <span>{pt(t, 'ck.boot.psHint')}{acs.length > 12 ? ` · ${pt(t, 'ck.boot.psMore', { count: acs.length - 12 })}` : ''}</span></div>
      <div className="spec-ac-list">{acs.slice(0, 12).map(ac => <div key={ac.id} className="spec-ac-row">
        <span className="sa-mono mono">{ac.id}</span>
        <span className="spec-ac-title">{ac.title || pt(t, 'ck.boot.psItem')}</span>
        {ac.type ? <span className="chip outline">{ac.type}</span> : null}</div>)}</div>
    </div> : null}
    <div className="spec-foot">
      <span className="spec-foot-note">{pt(t, 'ck.boot.foot')}</span>
      <div className="spec-actions sa-ck-boot-actions">
        <Button variant="primary" disabled={busy} onClick={() => { void actions.specDraft() }}>{pt(t, 'ck.action.specDraft')}</Button>
        <Button variant="outline" disabled={busy} onClick={() => { void actions.methodInit() }}>{pt(t, 'ck.action.methodInit')}</Button>
        <Button variant="outline" disabled={busy} onClick={() => { void actions.specAsk() }}>{pt(t, 'ck.action.specAsk')}</Button>
        <Button variant="ghost" disabled={busy} onClick={() => { void actions.specNudge() }}>{pt(t, 'ck.action.specNudge')}</Button>
      </div>
    </div>
  </div>
}

/**
 * @param {{ tone?: string, title: any, hint?: any, action?: any }} props
 */
/** The prototype's stopped body (`renderStoppedBody`): what the stop did, what it kept, and what it left for next time. */
function StoppedSheet({ goal, reason, nextAction, actions, show }) {
  const { t } = usePanel()
  const progress = progressOf(goal)
  const passed = Number(progress.passed) || 0
  const total = Number(progress.total) || 0
  const uncovered = Math.max(0, total - passed)
  const scope = goal.scope ?? []
  const kept = scope.map(entry => (entry?.uc || '')).filter(Boolean)
  const rows = [
    { key: 'tickets', label: pt(t, 'ck.stop.tickets'), value: pt(t, 'ck.stop.ticketsValue', { count: (goal.issues ?? []).length }) },
    { key: 'worktree', label: pt(t, 'ck.stop.worktree'), value: pt(t, 'ck.stop.worktreeValue') },
    { key: 'ci', label: pt(t, 'ck.stop.ci'), value: pt(t, 'ck.stop.ciValue') },
  ]
  return <section className="sa-ck-stopped stop-sheet" aria-label={pt(t, 'ck.stop.title')}>
    <div className="stop-head">
      <span className="chip muted">{pt(t, 'ck.stop.badge')}</span>
      <span className="stop-meta">{goal.lastActivityAt ? <When at={goal.lastActivityAt} /> : null}</span>
    </div>
    <h2>{pt(t, 'ck.stop.title')}</h2>
    <p>{pt(t, 'ck.stop.lede')}</p>
    <div className="stop-list">
      {rows.map(row => <div key={row.key} className="stop-row">
        <b>{row.label}</b><span className="stop-value">{row.value}</span>
        <span className="chip muted">{pt(t, 'ck.stop.kept')}</span>
      </div>)}
    </div>
    {kept.length ? <div className="stop-assets">{kept.map(id => <span key={id} className="chip outline">{id}</span>)}</div> : null}
    {progress.readProblem ? <div className="stop-note">{pt(t, 'ck.progress.unavailable')}</div> : total
      ? <div className="stop-note">{pt(t, 'ck.stop.note', { total, passed, uncovered })}</div>
      : null}
    {reason ? <div className="stop-note">{reason}</div> : null}
    {show('resume') ? <div className="stop-actions">
      {show('resume') ? <Button variant="primary" disabled={actions.busy} onClick={actions.resume}>{pt(t, 'ck.action.resume')}</Button> : null}
    </div> : null}
  </section>
}

/** A one-line state notice; most notices explain themselves without a button.
 * @param {{ tone?: string, title: any, hint?: any, action?: any }} props */
function Banner({ tone = 'info', title, hint, action }) {
  return <div className="sa-ck-banner" data-tone={tone} role={tone === 'danger' ? 'alert' : 'status'}>
    <div className="sa-ck-banner-main">
      <strong>{title}</strong>
      {hint ? <span className="sa-hint">{hint}</span> : null}
    </div>
    {action ? <div className="sa-ck-banner-actions">{action}</div> : null}
  </div>
}

/** 自主推进条：显式展示当前开关、节点进度和当前/等待节点，并提供暂停/恢复。 */
function AutonomyStrip({ goal, actions }) {
  const { t } = usePanel()
  const enabled = goal?.autonomy?.enabled === true
  const nodes = Array.isArray(goal?.workflow?.nodes) ? goal.workflow.nodes : []
  const done = nodes.filter(node => node.status === 'succeeded').length
  const active = nodes.find(node => ['dispatching', 'running', 'evaluating'].includes(node.status))
  const waiting = nodes.find(node => ['waiting-human', 'waiting-external'].includes(node.status))
  const pending = nodes.find(node => ['pending', 'ready'].includes(node.status))
  const current = active ?? waiting ?? pending
  const currentLabel = current ? String(current.lifecycleStage || current.id || '') : ''
  const state = stateOf(goal)
  if (state === 'done') return <section className="sa-ck-autonomy" data-autonomy={enabled ? 'on' : 'off'} data-ended="true"
    aria-label={pt(t, 'ck.autonomy.title')}>
    <div className="sa-ck-autonomy-head">
      <span className="sa-ck-evidence-title">{pt(t, 'ck.autonomy.title')}</span>
      <Tag tone="quiet">{pt(t, 'ck.autonomy.ended')}</Tag>
      {nodes.length ? <span className="sa-hint">{pt(t, 'ck.autonomy.progress', { done, total: nodes.length })}</span> : null}
    </div>
  </section>
  const canToggle = !['done', 'stopped'].includes(state)
  return <section className="sa-ck-autonomy" data-autonomy={enabled ? 'on' : 'off'}
    aria-label={pt(t, 'ck.autonomy.title')}>
    <div className="sa-ck-autonomy-head">
      <span className="sa-ck-evidence-title">{pt(t, 'ck.autonomy.title')}</span>
      <Tag tone={enabled ? 'info' : 'quiet'}>{pt(t, enabled ? 'ck.autonomy.on' : 'ck.autonomy.off')}</Tag>
      {nodes.length ? <span className="sa-hint">{pt(t, 'ck.autonomy.progress', { done, total: nodes.length })}</span> : null}
      {currentLabel ? <span className="sa-hint">
        {pt(t, waiting ? 'ck.autonomy.waiting' : 'ck.autonomy.current', { node: currentLabel })}
      </span> : null}
      {canToggle ? <Button size="sm" variant="outline" disabled={actions.busy}
        onClick={() => actions.autonomy?.(!enabled)}>{pt(t, enabled ? 'ck.autonomy.disable' : 'ck.autonomy.enable')}</Button> : null}
    </div>
    <p className="sa-hint">{pt(t, enabled ? 'ck.autonomy.hintOn' : 'ck.autonomy.hintOff')}</p>
  </section>
}

/** One goal's sheet: head + state banner + lanes + progress/conditions + Tickets + composer + activity. */
function GoalSheet({ goal, route, queue, actions, onSelect, readAt }) {
  const { t, navigate } = usePanel()
  const panel = usePanelData()
  const updatedAt = useGoalUpdateNotice(goal)
  const state = stateOf(goal)
  const phase = phaseOf(goal)
  const rootRef = useRef(null)
  const [focusAc, setFocusAc] = useState(undefined)
  const [noteOpen, setNoteOpen] = useState(false)
  const [noteKind, setNoteKind] = useState('augment')
  const [pkgOpen, setPkgOpen] = useState(false)
  useEffect(() => { setNoteOpen(false); setPkgOpen(false) }, [goal?.id])
  const openAc = useCallback(acId => {
    if (!acId) return
    setFocusAc({ id: String(acId), nonce: Date.now() })
  }, [])
  useEffect(() => { setFocusAc(undefined) }, [goal?.id])
  useEffect(() => {
    if (!focusAc?.id) return undefined
    let frame
    let attempts = 0
    const focusRow = () => {
      const root = rootRef.current
      const row = [...(root?.querySelectorAll?.('[data-ac-id]') ?? [])]
        .find(node => node.getAttribute('data-ac-id') === focusAc.id && node.closest?.('.sa-ck-ac-ledger'))
      if (!row) {
        attempts += 1
        if (attempts < 30 && typeof window.requestAnimationFrame === 'function') {
          frame = window.requestAnimationFrame(focusRow)
        }
        return
      }
      // Scroll only the drawer that owns the ledger. scrollIntoView also walks up to the host frame and drags the
      // whole DSH shell (header/sidebar) off screen, leaving a blank band below the panel.
      scrollPanelTo(row, { align: 'center' })
      if (!row.hasAttribute?.('tabindex')) row.setAttribute?.('tabindex', '-1')
      row.focus?.({ preventScroll: true })
    }
    if (typeof window.requestAnimationFrame === 'function') frame = window.requestAnimationFrame(focusRow)
    else focusRow()
    return () => { if (frame && typeof window.cancelAnimationFrame === 'function') window.cancelAnimationFrame(frame) }
  }, [focusAc, goal?.id, goal?.workflow?.acs?.length, goal?.workflow?.acs])
  // UI-03: stalled is a clock state, not an update announcement — it sits beside「最后活动」, not in the `role=status`
  // live region below, so a screen reader hears it when the sheet opens instead of being interrupted by every poll.
  const stall = stallTextOf(t, goal, 'sheet')
  const round = roundOf(goal), max = maxRoundsOf(goal)
  const nextAction = nextActionText(t, goal)
  const reason = needsReasonText(t, goal)
  const allowed = Array.isArray(goal?.actions)
    ? new Set(goal.actions.flatMap(item => {
      const name = String(typeof item === 'string' ? item : item?.id ?? item?.action ?? item?.key ?? '')
      const bare = name.replace(/^(goal|correction|ac)\./, '')
      return bare === 'create' ? ['augment', 'negate'] : [bare]
    }))
    : undefined
  // A finished goal is closed for good, but the scope is reusable: the only recovery from a premature「收口」is the
  // same「沿用范围建新目标」 the stopped goals offer (§12: a range change starts a new goal, it never reopens one).
  const show = key => goal?.inspection ? key==='stop' && goal.inspection.result==='running' && !goal.stopped : key === 'reuse' ? state === 'stopped' || state === 'done' : allowed ? allowed.has(key) : actions.defaults.includes(key)
  const openTicket = (id, run) => navigate({ page: 'cockpit', id, goal: goal.id, ...(run ? { run } : {}) })
  const spec = goal?.specs ?? {}
  const specMissing = spec.state === 'missing'
  const specParse = spec.state === 'parse-error'
  const specError = spec
  const notify = goal?.notify
  const octo = panel.data?.config?.octo ?? {}
  const watchedChats = Array.isArray(octo.watchChatIds)
    ? octo.watchChatIds.filter(id => typeof id === 'string' && id.trim()) : []
  const chatRepos = octo.chatRepos && typeof octo.chatRepos === 'object' ? octo.chatRepos : {}
  const chatTitles = octo.chatTitles && typeof octo.chatTitles === 'object' ? octo.chatTitles : {}
  const repoChats = watchedChats.filter(id => chatRepos[id] === goal.repo)
  const currentChat = typeof goal.chatId === 'string' && goal.chatId
    ? goal.chatId : (typeof notify?.chatId === 'string' ? notify.chatId : '')
  const chatLabel = id => chatTitles[id] ? `${chatTitles[id]}（${id}）` : id
  const chatChoices = [{ value: '', label: pt(t, 'ck.notify.none') },
    ...repoChats.map(id => ({ value: id, label: chatLabel(id) }))]
  if (currentChat && !repoChats.includes(currentChat)) {
    chatChoices.push({ value: currentChat, label: chatLabel(currentChat) })
  }
  const openComment = kind => { setNoteKind(kind === 'negate' ? 'negate' : 'augment'); setNoteOpen(true) }
  const wf = goal?.workflow
  const hasBlockingNode = (Array.isArray(wf?.nodes) ? wf.nodes : [])
    .some(node => ['waiting-human', 'waiting-external', 'blocked', 'failed'].includes(node?.status))
  const hasLedgerUrgency = Boolean(focusAc?.id)
    || goal?.compliance?.compliant === false
    || Boolean(wf?.readProblem || wf?.signatureProblem)
    || hasBlockingNode
    || Boolean(wf?.unknownProgramSlots?.length || wf?.unknownRunSlots?.length)
    || (Array.isArray(wf?.sites?.items) && wf.sites.items.some(item => item?.claim?.state === 'unknown' || item?.state === 'unknown'))
  const [ledgerOpen, setLedgerOpen] = useState(hasLedgerUrgency)
  useEffect(() => { setLedgerOpen(hasLedgerUrgency) }, [goal?.id, hasLedgerUrgency])
  const jumpToNeed = () => {
    setLedgerOpen(true)
    const run = () => {
      const root = rootRef.current
      if (!root) return
      const target = root.querySelector('.sa-ck-manual [data-attention-id]')
        || root.querySelector('.sa-ck-node-row[data-state="waiting-human"], .sa-ck-node-row[data-state="waiting-external"], .sa-ck-node-row[data-state="blocked"], .sa-ck-node-row[data-state="failed"]')
        || root.querySelector('.sa-ck-ac-row:not([data-state="passed"])')
        || root.querySelector('.sa-wf-program-reconcile, .sa-wf-run-reconcile, .sa-wf-sites[data-state="occupied"], .sa-ck-wf')
      if (!target) return
      scrollPanelTo(target, { align: 'center' })
      const button = target.querySelector?.('button:not([disabled])')
      if (button && typeof button.focus === 'function') button.focus({ preventScroll: true })
      else if (typeof target.focus === 'function') {
        if (!target.hasAttribute?.('tabindex')) target.setAttribute?.('tabindex', '-1')
        target.focus({ preventScroll: true })
      }
    }
    if (typeof window.requestAnimationFrame === 'function') window.requestAnimationFrame(run)
    else run()
  }
  const hasActionCard = state === 'blocked' || (isNeeds(goal) && state !== 'bootstrap')
  const actionDetail = (() => {
    const r = String(reason ?? '').trim()
    const n = String(nextAction ?? '').trim()
    if (r && n && r !== n) return `${r} · ${n}`
    return r || n || ''
  })()
  const canJumpHandle = hasBlockingNode
    || Boolean(goal?.progress?.manualPending?.length)
    || Boolean(wf && wf.legacy === false)
  const secondaryActions = [
    show('range') ? { key: 'range', label: pt(t, 'ck.action.range'), onSelect: actions.openRange } : null,
    show('close') ? { key: 'close', label: pt(t, 'ck.action.close'), disabled: actions.busy, onSelect: actions.close } : null,
    show('cancel') ? { key: 'cancel', label: pt(t, 'ck.action.cancel'), disabled: actions.busy, onSelect: actions.cancel } : null,
    show('stop') ? { key: 'stop', label: pt(t, 'ck.action.stop'), danger: true, onSelect: actions.openStop } : null,
    show('delete') ? { key: 'delete', label: pt(t, 'ck.action.delete'), danger: true, disabled: actions.busy, onSelect: actions.deleteGoal } : null,
  ].filter(Boolean)
  const hasDiagSection = Boolean(goal?.compliance || wf || (Array.isArray(goal?.activity) && goal.activity.length))
  return <div className="sa-ck-main main" ref={rootRef}>
    <div className="sa-ck-head page-head">
      <div className="sa-ck-idline crumb">
        <span className="sa-mono">{goal.id}</span>
        <Tag tone="quiet">{pt(t, goal?.mode === 'delivery' ? 'ck.mode.delivery' : 'ck.mode.loop')}</Tag>
        <span className="sa-hint">{[goal.repo, goal.env].filter(Boolean).join(' · ') || '—'}</span>
        {notify && notify.status !== 'bound'
          ? <Tag tone="warning">{pt(t, notify.status === 'unbound' ? 'ck.notify.unbound' : 'ck.notify.blocked')}</Tag>
          : null}
        {/* §13.3: a goal cut from another one keeps that link visible — the origin's evidence is what justifies the range. */}
        {originOf(goal)
          ? <button type="button" className="sa-ck-from" onClick={() => onSelect?.(originOf(goal))}>
            {pt(t, 'ck.fromGoal', { id: originOf(goal) })}</button>
          : null}
        {goal?.lastActivityAt ? <span className="sa-ck-last crumb-right">{pt(t, 'ck.lastActive')} <When at={goal.lastActivityAt} /></span> : null}
        {stall ? <span className="sa-ck-stall">{stall}</span> : null}
        {readAt ? <span className="sa-hint sa-ck-readat">{pt(t, 'ck.readAt', { at: hhmm(readAt, t.lang) || '—' })}</span> : null}
        <span className="sa-ck-updated" role="status">
          {updatedAt ? <Tag tone="info">{pt(t, 'ck.stateUpdated')} · <When at={updatedAt} /></Tag> : null}
        </span>
      </div>
      <div className="sa-ck-title-row title-row">
        <h2 className="sa-ck-title page-title">{titleOf(goal)}</h2>
        <div className="sa-ck-head-actions actions">
          {show('open') ? <Button variant="primary" disabled={actions.busy} onClick={actions.open}>{pt(t, 'ck.action.open')}</Button> : null}
          {state === 'done'
            ? <Button variant="ghost" disabled title={pt(t, 'ck.comment.done')}>{pt(t, 'ck.action.augment')}</Button>
            : show('augment') || show('negate') ? <Button variant="ghost" icon={<Icon name="message" size={14} />}
              onClick={() => openComment(show('augment') ? 'augment' : 'negate')}>{pt(t, 'ck.action.augment')}</Button> : null}
          <Button variant="outline" onClick={() => setPkgOpen(true)}>{pt(t, 'ck.package.open')}</Button>
          {secondaryActions.length > 3
            ? <Menu label={pt(t, 'ck.sheet.moreActions')} iconName="more" items={secondaryActions} />
            : <>
              {show('range') ? <Button variant="outline" onClick={actions.openRange}>{pt(t, 'ck.action.range')}</Button> : null}
              {show('close') ? <Button variant="outline" disabled={actions.busy} onClick={actions.close}>{pt(t, 'ck.action.close')}</Button> : null}
              {show('delete') ? <Button variant="ghost" className="btn-danger-ghost" disabled={actions.busy}
                onClick={actions.deleteGoal}>{pt(t, 'ck.action.delete')}</Button> : null}
              {show('cancel') ? <Button variant="outline" disabled={actions.busy} onClick={actions.cancel}>{pt(t, 'ck.action.cancel')}</Button> : null}
              {show('stop') ? <Button variant="ghost" className="btn-danger-ghost" icon={<Icon name="stop" size={14} />} onClick={actions.openStop}>{pt(t, 'ck.action.stop')}</Button> : null}
            </>}
        </div>
      </div>
      {goal.recap && <section data-testid="inspection-recap">
        <strong>{pt(t,'ck.recap.title')} · {goal.recap.verified}/{goal.recap.conditions.length} · {pt(t,goal.recap.complete?'ck.inspect.pass':'ck.recap.partial')}</strong>
        <p>{pt(t,'ck.recap.scope')}</p>
        <p>{pt(t,goal.recap.restored?'ck.new.restored':'ck.new.unresolved')} · {pt(t,goal.recap.released?'ck.recap.release':'ck.recap.held')}</p>
        <code>{goal.recap.commit} {goal.recap.error}</code>
      </section>}
      {goal.inspection && goal.inspection.result!=='running' && (goal.inspection.proposal||!goal.inspection.restored||!goal.inspection.released) &&
        <button type="button" onClick={actions.reconcile}>{pt(t,!goal.inspection.restored||!goal.inspection.released?'ck.inspect.recover':goal.inspection.error==='evidence-invalid'?'ck.inspect.missing':'ck.inspect.recheck')}</button>}
      {goal.inspection?.help && <p>{goal.inspection.help.level} · {goal.inspection.help.members.length} · {goal.inspection.help.state}</p>}
      {goal.inspection?.proposal && <div data-testid="inspection-proof">
        <strong>{pt(t,'ck.inspect.proof')} · {goal.inspection.proposal.model}</strong>
        {goal.inspection.error==='evidence-invalid' ? <div role="alert">{pt(t,'ck.inspect.invalid')}
          <ol>{goal.inspection.manifest?.map((hash,i)=><li key={i}><code>{hash}</code></li>)}</ol></div> :
          <ol>{goal.inspection.observations?.map((row,i)=><li key={row.node}>
            {goal.inspection.proposal.answer.checks.find(c=>c.index===i)?.condition} · HTTP {row.status} · {pt(t,row.passed?'ck.inspect.pass':'ck.inspect.fail')}
            <code title={goal.inspection.manifest?.[i]}> {goal.inspection.manifest?.[i]?.slice(0,12)}</code>
          </li>)}</ol>}
      </div>}
      {goal.inspection?.changes?.length>0 && <div data-testid="change-ledger">
        <strong>{pt(t,'ck.new.ledger')} · {pt(t,goal.inspection.restored?'ck.new.restored':'ck.new.unresolved')}</strong>
        <ul>{goal.inspection.changes.map(row=><li key={row.path}>
          {row.phase} · {row.path} · {row.state}{row.retainReason?' · '+row.retainReason:''}
        </li>)}</ul>
      </div>}
      <div className="sa-ck-meta meta-row">
        {scopeIdsOf(goal).length
          ? scopeIdsOf(goal).map(id => <span key={id} className="meta-scope"><Tag tone="outline">{id}</Tag></span>)
          : <span className="sa-hint meta-item sa-ck-scope-none">{pt(t, 'ck.scopeNone')}</span>}
        <span className="sa-hint meta-item">{roundTextOf(t, goal)}</span>
        {(Number.isFinite(goal.roundTickets) ? goal.roundTickets : ticketsOf(goal).length)
          ? <span className="sa-hint meta-item">{pt(t, 'ck.ticketsThisRound', { count: Number.isFinite(goal.roundTickets) ? goal.roundTickets : ticketsOf(goal).length })}</span> : null}
        {goal.workflow?.contract?.target ? <span className="sa-mono sa-goal-version" title={goal.workflow.contract.target}>{String(goal.workflow.contract.target).slice(0, 12)} · r{goal.workflow.contract.revision}</span> : null}
        <StatePill goal={goal} />
        {isNeeds(goal) ? <Tag tone="warning">{pt(t, 'ck.needsBadge')}</Tag> : null}
      </div>
    </div>
    {/* Layer 1: Unified first-viewport decision / next-step card (no duplicate banner + next-action text). */}
    {hasActionCard
      ? <div className="sa-ck-action-card sa-ck-next next-action" data-tone="warning">
        <div className="sa-ck-next-main">
          <b>{pt(t, state === 'blocked' ? 'ck.banner.blocked' : 'ck.banner.needs')}</b>
          {actionDetail ? <span>{actionDetail}</span> : null}
        </div>
        <div className="sa-ck-action-btns">
          {canJumpHandle ? <Button size="sm" variant="primary" onClick={jumpToNeed}>{pt(t, 'ck.sheet.goHandle')}</Button> : null}
          {show('reuse') ? <Button size="sm" variant="outline" onClick={actions.openReuse}>{pt(t, 'ck.action.reuse')}</Button> : null}
        </div>
      </div>
      : (nextAction || state === 'done' || (state === 'stopped' && show('reuse')))
        ? <div className="sa-ck-next next-action">
          <div className="sa-ck-next-main"><b>{pt(t, 'ck.next')}</b>
            <span>{nextAction || pt(t, state === 'done' ? 'ck.done.next' : 'ck.action.resume')}</span></div>
          {show('reuse') ? <Button variant="outline" onClick={actions.openReuse}>{pt(t, 'ck.action.reuse')}</Button> : null}
        </div> : null}
    {notify && notify.status !== 'bound' ? <Banner tone="warning"
      title={pt(t, notify.status === 'unbound' ? 'ck.notify.unbound' : 'ck.notify.blocked')}
      hint={codedText(t, notify.reason ?? '', notify.reasonI18n)} /> : null}
    {show('notify') || currentChat ? <div className="sa-ck-notify-row">
      <label className="sa-ck-notify-pick">
        <span className="sa-field-head">{pt(t, 'ck.notify.label')}</span>
        <Select value={currentChat} disabled={state === 'done'} onChange={value => actions.notifyChat(value)}
          options={chatChoices} />
      </label>
      <span className="sa-hint">{state === 'done'
        ? (currentChat ? pt(t, 'ck.notify.bound', { chat: chatLabel(currentChat) }) : pt(t, 'ck.notify.none'))
        : (repoChats.length ? pt(t, 'ck.notify.hint', { repo: goal.repo ?? '—' }) : pt(t, 'ck.notify.noChat'))}</span>
      {currentChat && state !== 'done' ? <Button size="sm" variant="ghost" disabled={actions.busy}
        onClick={() => actions.notifyChat('')}>{pt(t, 'ck.notify.clear')}</Button> : null}
    </div> : null}
    {state === 'queued' ? <Banner title={pt(t, 'ck.banner.queued')}
      hint={goal.blockedBy ? pt(t, 'ck.banner.queuedBlockedBy', { id: goal.blockedBy }) : pt(t, 'ck.banner.queuedHint')}
      action={show('cancel') ? <Button variant="outline" disabled={actions.busy} onClick={actions.cancel}>{pt(t, 'ck.action.cancel')}</Button> : null} /> : null}
    {state === 'bootstrap' ? <SpecBootSheet goal={goal} queue={queue} busy={actions.busy} actions={actions}
      onOpenTicket={openTicket} /> : null}
    {state === 'stopped' ? <StoppedSheet goal={goal} reason={reason} nextAction={nextAction} actions={actions} show={show} /> : null}
    {specMissing || specParse ? <Banner tone="danger"
      title={specMissing
        ? pt(t, 'ck.banner.specMissing', { path: specError?.path ?? spec.path ?? '—' })
        : pt(t, 'ck.banner.specParse', { where: `${spec?.error?.file ?? spec.path ?? '—'}${spec?.error?.line ? `:${spec.error.line}` : ''}` })}
      hint={spec?.error?.message ?? undefined}
      action={<Button size="sm" variant="outline" disabled={actions.busy} onClick={() => { void actions.reload() }}>{pt(t, 'ck.banner.retryDetect')}</Button>} /> : null}
    {state === 'bootstrap' || spec.state !== 'ok' ? <RepoProbe goal={goal} onDone={actions.reload} /> : null}
    {goal.checklist && <details data-field="task-checklist">
      <summary>{goal.checklist.taskId} · {pt(t, 'ck.task.review')} · {goal.checklist.rows.filter(row => row.state === 'passed').length}/{goal.checklist.rows.length}</summary>
      <p>{goal.checklist.revision} · {goal.checklist.digest} · {goal.checklist.target} · {goal.checklist.blockers.join(', ')}</p>
      {goal.checklist.rows.map((row, i) => <div key={i}><strong>{row.slice} · {row.uc} · {row.id} · {pt(t, taskStateKeys[row.state] ?? 'ck.task.blocked')}</strong> {row.exclusion}
        {row.history.map(item => <p key={item.goalId}>{item.goalId} · {item.title} · {item.target} · {item.state} · {JSON.stringify(item.refs)}</p>)}</div>)}
    </details>}
    {goal.workflow?.legacy === false ? <AutonomyStrip goal={goal} actions={actions} /> : null}

    {/* Layer 2: Core progress — conditions, issues, evidence, collaboration summary, ordered task lanes. */}
    <ConditionsBlock goal={goal} onOpenAc={openAc} onOpenTicket={openTicket} />
    <IssuesBlock goal={goal} onOpen={openTicket} />
    {state === 'done' ? null : <EvidenceBlock goal={goal} confirm={actions.confirmAc} requestEvidence={actions.requestEvidence}
      refresh={actions.refresh} busy={actions.busy} disabled={['stopped', 'done'].includes(state)} />}
    {state === 'done' ? null : <SpecBar goal={goal} />}
    <GoalCollabSummary collaboration={goal?.collaboration} />
    {goal?.collaboration ? null : <CollabStrip goal={goal} queue={queue} onOpenMembers={actions.openMembers} />}
    {state === 'bootstrap' ? null : <PhaseLanes goal={goal} queue={queue} onOpen={openTicket} />}
    {phase || state === 'bootstrap' ? null : <TicketsBlock goal={goal} queue={queue} onOpen={openTicket} />}

    {/* Layer 3: Collapsible engineering ledger & diagnostics — auto-opened only when human/blocking attention exists. */}
    {hasDiagSection ? <details className="sa-ck-ledger-fold" open={ledgerOpen}
      onToggle={event => setLedgerOpen(Boolean(event.currentTarget?.open))}>
      <summary className="sa-ck-ledger-fold-summary">
        <span className="sa-ck-evidence-title">{pt(t, 'ck.sheet.diagTitle')}</span>
        <span className="sa-hint">{pt(t, 'ck.sheet.diagHint')}</span>
      </summary>
      <div className="sa-ck-ledger-fold-body">
        <ComplianceCard goal={goal} />
        <WorkflowBlock goal={goal} adjustRounds={actions.openRange} confirmTarget={actions.confirmTarget} verifyIntegration={actions.verifyIntegration} createIntegration={actions.createIntegration} acceptException={actions.acceptException}
          confirmScope={actions.confirmScope} bindCandidate={actions.bindCandidate} importValidation={actions.importValidation}
          acceptWorkflow={actions.acceptWorkflow} reconcileProgram={actions.reconcileProgram}
          reconcileRun={actions.reconcileRun} reconcileSite={actions.reconcileSite}
          busy={actions.busy} disabled={['stopped', 'done'].includes(state)}
          retryNode={actions.retryNode} confirmAc={actions.confirmAc} resolveFinding={actions.resolveFinding} onOpenTicket={openTicket}
          highlightAcId={focusAc?.id} onRefresh={actions.refresh} />
        <ActivityBlock goal={goal} />
      </div>
    </details> : null}
    <GoalCommentModal goal={goal} open={noteOpen} initialKind={noteKind} stopped={state === 'stopped'}
      busy={actions.busy} onClose={() => setNoteOpen(false)} onSubmit={actions.correction} />
    <DeliverablePackage goal={goal} open={pkgOpen} onClose={() => setPkgOpen(false)}
      onOpenTicket={openTicket} onOpenAc={openAc} />
  </div>
}

export function CockpitPage({ route }) {
  const { t, navigate, call, notify, surface } = usePanel()
  const panel = usePanelData()
  // 自主推进按 15 秒调度推进；驾驶舱同频回读，运行时节点/候选变化不至于半分钟才出现。
  const list = useLiveResource('engine/goals', {}, 15000, { pollQuery: { cached: 1 } })
  // 「需要你」工作台把目标级需要与工单级 blocking 待办放在同一处；只有 Host 暴露 inbox 时才请求（旧 Host 不 404 轮询）。
  const inbox = useLiveResource('engine/inbox', {}, 30000, { enabled: Boolean(panel.data?.inbox) })
  const [filter, setFilter] = useState(() => {
    const saved = recallPageState('cockpit')?.filter
    return ['all', 'active', 'needs', 'stopped'].includes(saved) ? saved : undefined
  })
  const changeFilter = value => { setFilter(value); rememberPageState('cockpit', { filter: value }) }
  const [newOpen, setNewOpen] = useState(false)
  const [reuseGoal, setReuseGoal] = useState(undefined)
  const [stopOpen, setStopOpen] = useState(false)
  const [deleteOpen, setDeleteOpen] = useState(false)
  const [membersOpen, setMembersOpen] = useState(false)
  const [rangeOpen, setRangeOpen] = useState(false)
  const [kind, setKind] = useState('augment')
  const [askReply, setAskReply] = useState('')

  const goals = Array.isArray(list.data?.goals) ? list.data.goals.filter(goal => goal && goal.id).map(viewOf) : []
  // UI-03: the sheet says when the rows on screen were read. `usePoll` answers with the previous document object while
  // a poll returns the same rows, so this only advances when the data really changed — a heartbeat is not progress.
  const [readAt, setReadAt] = useState(null)
  useEffect(() => { if (list.data) setReadAt(new Date()) }, [list.data])
  const recovery = ['corrupt-index', 'missing-index'].includes(list.data?.recovery?.kind) ? list.data.recovery : null
  const queue = new Map((Array.isArray(list.data?.queue) ? list.data.queue : []).filter(row => row?.ticket).map(row => [row.ticket, row]))
  const unlinkedTickets = unlinkedTicketRows(goals, queue)
  const ticketTitles = new Map()
  for (const row of queue.values()) if (row.ticket && row.title) ticketTitles.set(String(row.ticket), String(row.title))
  for (const goal of goals) {
    for (const ticket of Array.isArray(goal?.tickets) ? goal.tickets : []) {
      if (ticket?.id && ticket?.title) ticketTitles.set(String(ticket.id), String(ticket.title))
    }
  }
  const inboxItems = Array.isArray(inbox.data?.items) ? inbox.data.items : []
  const pinsSupported = Array.isArray(inbox.data?.attentionPins)
  const serverPins = pinsSupported ? inbox.data.attentionPins.filter(key => typeof key === 'string') : []
  const mergedReminders = Array.isArray(inbox.data?.mergedReminders) ? inbox.data.mergedReminders : []
  const [pinPreview, setPinPreview] = useState({})
  const [pinBusy, setPinBusy] = useState(() => new Set())
  const [reminderBusy, setReminderBusy] = useState(() => new Set())
  const pinSet = new Set(serverPins)
  for (const [key, value] of Object.entries(pinPreview)) { if (value) pinSet.add(key); else pinSet.delete(key) }
  const attentionPins = [...pinSet]
  const attentionGroups = buildAttentionGroups({ t, goals, inboxItems, ticketTitles, pins: attentionPins })
  const preferred = goals.find(goal => isNeeds(goal)) ?? goals.find(goal => stateOf(goal) === 'active') ?? goals.find(goal => stateOf(goal) === 'queued') ?? goals[0]
  const selected = goals.find(goal => goal.id === route.goal) ?? preferred
  const select = useCallback(id => navigate({ page: 'cockpit', goal: id }), [navigate])
  const reload = list.reload
  // The top bar's「需要你处理 N 件」comes from its own `engine/status` poll (30s). A goal action just changed that
  // number, so refresh both or the panel argues with itself for half a minute.
  const panelReload = panel.reload
  const reloadInbox = inbox.reload
  const reloadAll = useCallback(async () => {
    await Promise.all([reload(), panelReload?.(), reloadInbox?.()])
  }, [reload, panelReload, reloadInbox])
  const togglePin = useCallback(async (item, nextPinned) => {
    const key = item?.key
    if (!key || !pinsSupported) return
    setPinPreview(prev => ({ ...prev, [key]: nextPinned }))
    setPinBusy(prev => new Set(prev).add(key))
    try {
      await call('POST engine/attention/pin', { body: { key, pinned: nextPinned } })
      await reloadInbox?.().catch(() => {})
    } catch (error) {
      notify(pt(t, 'ck.needs.pinError', { error: errorTextOf(error) }))
    } finally {
      setPinPreview(prev => { const next = { ...prev }; delete next[key]; return next })
      setPinBusy(prev => { const next = new Set(prev); next.delete(key); return next })
    }
  }, [call, notify, pinsSupported, reloadInbox, t])
  const reminderAct = useCallback(async (reminder, action) => {
    const id = reminder?.id
    if (!id || !['read', 'close'].includes(action)) return
    setReminderBusy(prev => new Set(prev).add(id))
    try {
      await call(`POST engine/notification/:id/${action}`, { id })
      await reloadInbox?.().catch(() => {})
    } catch (error) {
      notify(pt(t, 'ck.reminders.actionError', { error: errorTextOf(error) }))
    } finally {
      setReminderBusy(prev => { const next = new Set(prev); next.delete(id); return next })
    }
  }, [call, notify, reloadInbox, t])

  const busy = useRef(false)
  const act = useCallback(async (action, body = {}) => {
    if (!selected) return undefined
    busy.current = true
    try { return await call('POST engine/goal/:id/action', { id: selected.id, body: { action, payload: body } }) }
    finally { busy.current = false }
  }, [call, selected])

  const notifyError = useCallback(error => notify(pt(t, 'ck.action.error', { error: errorTextOf(error) })), [notify, t])
  const run = useAction(async (action, body, successKey, values) => {
    try {
      await act(action, body)
      if (successKey) notify(pt(t, successKey, values))
      await reloadAll()
      return true
    } catch (error) { notifyError(error); return false }
  })
  // 工作流写动作把失败对象交还弹窗，409 时保留草稿、清旧版本可提交状态并刷新当前版本，由用户手动重试。
  const runWorkflow = useCallback(async (action, body, successKey, values) => {
    try {
      const data = await act(action, body)
      if (successKey) notify(pt(t, successKey, values))
      await reloadAll().catch(() => {})
      return { ok: true, data }
    } catch (error) {
      notifyError(error)
      await reloadAll().catch(() => {})
      return { ok: false, error }
    }
  }, [act, notify, reloadAll, notifyError, t])
  const correction = useCallback(async (correctionKind, text) => {
    try {
      const saved = await act('correction.create', { kind: correctionKind, text })
      // A stopped goal has no next round; telling the reader it applies next round would be false until it resumes.
      notify(pt(t, saved?.duplicate ? 'ck.composer.duplicate'
        : stateOf(selected ?? {}) === 'stopped' ? 'ck.composer.savedStopped' : 'ck.composer.saved'))
      await reloadAll()
      return true
    } catch (error) { notifyError(error); return false }
  }, [act, notify, reload, notifyError, t, selected])
  const confirmAc = useCallback(async (request, evidence) => {
    const data = await call('POST engine/goal/:id/action', { id: request.goalId,
      body: { action: 'ac.confirm', payload: { acId: request.acId, result: request.result, evidence,
        expectedRevision: request.expectedRevision, expectedTarget: request.expectedTarget, requestId: request.requestId } } })
    // Refresh failure cannot turn a durable receipt into a failed submission.
    void reloadAll().catch(notifyError)
    return data
  }, [call, reloadAll, notifyError])
  const openReuse = useCallback(() => { setReuseGoal(selected); setNewOpen(true) }, [selected])
  // UI-01/UI-02: clicking a「需要你」item either opens its Ticket drawer or selects the goal and moves focus to the
  // matching section/row (AC queue, workflow node, or the top of the sheet). The workspace stays the same screen.
  const [pendingAttention, setPendingAttention] = useState(undefined)
  const pageRef = useRef(null)
  const openAttention = useCallback((item, goalId) => {
    if (!item) return
    if (item.source === 'inbox') {
      if (!item.ticketId) return
      navigate({ page: 'cockpit', id: item.ticketId, ...(goalId ? { goal: goalId } : {}), ...(item.runId ? { run: item.runId } : {}) })
      return
    }
    if (!goalId) return
    setPendingAttention({ goalId, id: item.id, kind: item.kind })
    select(goalId)
  }, [navigate, select])
  const openDecision = useCallback(decision => {
    if (!decision) return
    if (decision.source === 'inbox' && decision.ticketId) {
      navigate({ page: 'cockpit', id: String(decision.ticketId), ...(decision.goalId ? { goal: String(decision.goalId) } : {}) })
      return
    }
    if (decision.goalId) { select(String(decision.goalId)); return }
    if (decision.ticketId) navigate({ page: 'cockpit', id: String(decision.ticketId) })
  }, [navigate, select])
  useEffect(() => {
    if (!pendingAttention || route.goal !== pendingAttention.goalId) return undefined
    let frame
    let attempts = 0
    const focusTarget = () => {
      const root = pageRef.current ?? surface?.current ?? document
      const row = [...(root.querySelectorAll?.('[data-attention-id]') ?? [])]
        .find(node => node.getAttribute('data-attention-id') === pendingAttention.id)
      const sectionName = pendingAttention.kind === 'ac-confirm' ? 'evidence'
        : pendingAttention.kind === 'workflow-node' || pendingAttention.kind === 'workflow-human' || pendingAttention.kind === 'workflow-ledger'
          ? 'workflow' : 'top'
      const section = sectionName === 'top'
        ? (root.querySelector?.('.sa-ck2-drawer-body') ?? root.querySelector?.('.sa-ck-main'))
        : root.querySelector?.(`[data-attention-section="${sectionName}"]`)
      const target = row ?? section
      if (!target) {
        attempts += 1
        if (attempts < 12 && typeof window.requestAnimationFrame === 'function') {
          frame = window.requestAnimationFrame(focusTarget)
        } else setPendingAttention(undefined)
        return
      }
      scrollPanelTo(target, { align: 'center' })
      const button = row?.querySelector?.('button:not([disabled])') ?? section?.querySelector?.('button:not([disabled])')
      if (button && typeof button.focus === 'function') button.focus({ preventScroll: true })
      else if (typeof target.focus === 'function') {
        if (!target.hasAttribute?.('tabindex')) target.setAttribute?.('tabindex', '-1')
        target.focus({ preventScroll: true })
      }
      setPendingAttention(undefined)
    }
    if (typeof window.requestAnimationFrame === 'function') frame = window.requestAnimationFrame(focusTarget)
    else focusTarget()
    return () => { if (frame && typeof window.cancelAnimationFrame === 'function') window.cancelAnimationFrame(frame) }
  }, [pendingAttention, route.goal, surface])

  const actions = {
    defaults: stateOf(selected ?? {}) === 'stopped'
      ? ['resume', 'reuse', 'close', 'delete', 'augment', 'notify']
      : stateOf(selected ?? {}) === 'queued'
        ? ['open', 'range', 'cancel', 'delete', 'notify']
        : stateOf(selected ?? {}) === 'done'
          ? ['reuse']
          : stateOf(selected ?? {}) === 'bootstrap'
            ? ['stop', 'notify']
            : isNeeds(selected ?? {})
              ? ['augment', 'negate', 'range', 'stop', 'notify']
              : ['augment', 'negate', 'stop', 'notify'],
    busy: run.busy,
    openRange: () => setRangeOpen(true),
    openStop: () => setStopOpen(true),
    deleteGoal: () => setDeleteOpen(true),
    openMembers: () => setMembersOpen(true),
    openReuse,
    open: () => { void run.run('goal.open', {}, 'ck.action.opened', { id: selected?.id }) },
    autonomy: enabled => { void run.run('goal.autonomy', { enabled: enabled === true },
      enabled ? 'ck.autonomy.resumed' : 'ck.autonomy.paused') },
    cancel: () => { void run.run('goal.cancel', {}, 'ck.action.cancelled', { id: selected?.id }) },
    reconcile: () => { void run.run('goal.reconcile', {}, 'ck.inspect.checked', { id: selected?.id }) },
    resume: () => { void run.run('goal.resume', {}, 'ck.action.resumed', { id: selected?.id }) },
    close: () => { void run.run('goal.close', {}, 'ck.action.closed', { id: selected?.id }) },
    notifyChat: chatId => {
      const id = typeof chatId === 'string' ? chatId.trim() : ''
      void run.run('goal.notify', { chatId: id }, id ? 'ck.notify.saved' : 'ck.notify.cleared', { chat: id })
    },
    confirmAc,
    // G-000012: 补证请求成功后刷新失败不能把已落账的请求误报为失败。
    requestEvidence: async payload => {
      const data = await act('ac.request-evidence', payload)
      try { await reloadAll() } catch { notify(pt(t, 'ck.evidence.refreshFailed')) }
      return data
    },
    refresh: () => { void reloadAll().catch(notifyError) },
    // M1 目标级验证：确认候选版本 / 记录例外；动作 id 走 §13.5 的 POST engine/goal/:id/action。
    confirmTarget: (target, environment, expected) => runWorkflow('workflow.confirm', { target, environment, ...expected }, 'ck.wf.confirmedToast', { target }),
    confirmScope: payload => runWorkflow('workflow.confirm-scope', payload, 'ck.wf.scopeConfirmedToast'),
    bindCandidate: payload => runWorkflow('workflow.bind-candidate', payload, 'ck.wf.boundToast', { target: payload?.candidate ?? '' }),
    importValidation: payload => runWorkflow('workflow.validation.import', payload, 'ck.wf.importedToast', { count: payload?.records?.length ?? 0 }),
    verifyIntegration: async payload => {
      try {
        const data = await act('workflow.integration.verify', payload)
        notify(pt(t, 'ck.integration.verifiedToast'))
        await reloadAll().catch(() => {})
        return { ok: true, data }
      } catch (error) {
        await reloadAll().catch(() => {})
        return { ok: false, error }
      }
    },
    createIntegration: async payload => {
      try {
        const data = await act('workflow.integration.create', payload)
        notify(pt(t, 'ck.integration.createdToast'))
        await reloadAll().catch(() => {})
        return { ok: true, data }
      } catch (error) {
        await reloadAll().catch(() => {})
        return { ok: false, error }
      }
    },
    acceptException: (acId, reason, expected) => runWorkflow('workflow.decide', { acId, reason, ...expected }, 'ck.wf.exceptedToast', { ac: acId }),
    acceptWorkflow: payload => runWorkflow('workflow.accept', payload, 'ck.wf.acceptedToast'),
    // P0：未知程序槽位核对成功后的刷新失败同样不能把已落账的决定误报为失败。
    reconcileProgram: async payload => {
      const data = await act('workflow.reconcile-program', payload)
      try { await reloadAll() } catch (error) { notifyError(error) }
      return data
    },
    // UC-RUN-RECONCILE：未知运行预留核对成功后刷新失败同样不能把已落账的决定误报为失败。
    reconcileRun: async payload => {
      const data = await act('workflow.reconcile-run', payload)
      try { await reloadAll() } catch (error) { notifyError(error) }
      return data
    },
    reconcileSite: async payload => {
      const data = await act('workflow.reconcile-site', payload)
      try { await reloadAll() } catch (error) { notifyError(error) }
      return data
    },
    retryNode: async (nodeId, body) => {
      const data = await act('workflow.retry', body)
      await reloadAll().catch(notifyError)
      return data
    },
    resolveFinding: (findingId, note, expected) => run.run('workflow.resolve-finding', { findingId, note, ...expected }, 'ck.wf.finding.resolvedToast', { id: findingId }),
    correction,
    // §13.5 spec.ask: the host posts the message when the goal knows its group; otherwise it hands back the text to paste.
    specAsk: async () => {
      try {
        const data = await act('spec.ask')
        if (data?.throttled) { notify(pt(t, 'ck.action.specAskThrottled')); await reloadAll(); return }
        // §13.6: the host posts it when the goal knows its group; the copy dialog is the fallback, not the default.
        if (data?.sent === true) { notify(pt(t, 'ck.action.specAsked')); await reloadAll(); return }
        if (data?.reply) setAskReply(String(data.reply))
        else notify(pt(t, 'ck.action.specAsked'))
        await reloadAll()
      } catch (error) { notifyError(error) }
    },
    // When the goal knows its group and a client is at hand the host posts the nudge; show what went out. Otherwise the
    // host records the nudge only, so the toast must not claim a send it did not make.
    specNudge: async () => {
      try {
        const data = await act('spec.nudge')
        // The host refuses to repeat a nudge for the same spec table within a day; say that instead of showing the text
        // it did not post.
        if (data?.throttled) { notify(pt(t, 'ck.action.specNudgeThrottled')); await reloadAll(); return }
        // A posted nudge is done: showing the copy dialog for a line the group already read is the confusing half.
        if (data?.sent === true) { notify(pt(t, 'ck.action.specNudged')); await reloadAll(); return }
        // No client: say it was only recorded, then hand over the sentence the toast just referred to.
        if (data?.reply) { notify(pt(t, 'ck.action.specNudgeDraft')); setAskReply(String(data.reply)); return }
        notify(pt(t, 'ck.action.specNudgeDraft'))
      } catch (error) { notify(pt(t, 'ck.action.error', { error: error?.message ?? String(error) })) }
    },
    // §5.3: bootstrapping is a delivery ticket, not a human writing the AC table by hand. The Ticket lands in the
    // executor queue, so refresh the status model as well as the goal list (the header 队列 number comes from it).
    specDraft: async () => {
      try {
        const data = await act('spec.draft')
        // The server hands back the drafting ticket already in the queue instead of opening a second one.
        notify(pt(t, data?.revised ? 'ck.action.specDraftedRevised'
          : data?.reused ? 'ck.action.specDraftedReused' : 'ck.action.specDrafted'))
        await reloadAll()
        await panel.reload?.()
      } catch (error) { notifyError(error) }
    },
    // §7.7: the Method Pack bootstrap is a ticket too; both enforce and shadow may start it because it is the repair path.
    methodInit: async () => {
      try {
        const data = await act('method.init')
        notify(pt(t, data?.revised ? 'ck.action.methodInitRevised'
          : data?.reused ? 'ck.action.methodInitReused' : 'ck.action.methodInitCreated'))
        await reloadAll()
        await panel.reload?.()
      } catch (error) { notifyError(error) }
    },
    reload,
  }

  // Ticket detail replaces the goal sheet's focus but keeps the rail; it is a drawer, not a page.
  const openTicket = route.id
  const closeTicket = () => navigate({ page: 'cockpit', ...(route.goal ? { goal: route.goal } : {}) })

  useEffect(() => {
    if (!(openTicket || route.goal)) return undefined
    const onKeyDown = event => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      if (event.target !== window && event.target !== document && !surface.current?.contains(event.target)) return
      event.stopPropagation()
      if (openTicket) closeTicket()
      else navigate({ page: 'cockpit' })
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  })

  // 404 without an unreachable marker: the host has no goal API yet. Say so calmly; every other page still works.
  const unsupported = list.error?.missing === true
  const offline = list.error && list.error.details?.unreachable === true

  let body
  if (!list.data && list.error) {
    body = unsupported
      ? <EmptyState icon="decision" title={pt(t, 'ck.unsupported.title')} hint={pt(t, 'ck.unsupported.hint')} />
      : <ErrorState error={list.error} onRetry={() => { void reloadAll() }} />
  } else if (!list.data) body = <div className="sa-ck-skeleton" role="status" aria-busy="true" aria-label={t('loading')}>
    <span className="sa-sr-only">{t('loading')}</span>
    {/* §13.9: the prototype's loading state is a pair of short bars over one tall block, not a stack of lines. */}
    <div className="skeleton-pair"><div className="skeleton" /><div className="skeleton" /></div>
    <div className="skeleton skeleton-board" />
  </div>
  // §13.9: the prototype's empty state is three steps (说清范围 → 确认完成条件 → 只在需要时介入)，不是一句提示。
  else if (!goals.length && !unlinkedTickets.length && recovery) body = <EmptyState icon="scope" title={pt(t, 'ck.recovery.emptyTitle')}
    hint={pt(t, 'ck.recovery.emptyHint')}
    action={<Button variant="primary" onClick={() => setNewOpen(true)}>{pt(t, 'ck.newGoal')}</Button>} />
  else if (!goals.length && !unlinkedTickets.length) body = <div className="sa-ck-empty empty-wrap">
    <span className="sa-ck-empty-mark empty-mark" aria-hidden="true"><Icon name="scope" size={28} /></span>
    <h2 className="sa-ck-empty-title">{pt(t, 'ck.empty.title')}</h2>
    <p className="sa-hint">{pt(t, 'ck.empty.hint')}</p>
    <ol className="sa-ck-empty-steps empty-steps">
      {['scope', 'done', 'intervene'].map((key, index) => <li key={key} className="sa-ck-empty-step empty-step">
        <b>{index + 1} · {pt(t, `ck.empty.step.${key}.title`)}</b>
        <small>{pt(t, `ck.empty.step.${key}.hint`)}</small>
      </li>)}
    </ol>
    <div className="sa-ck-empty-actions empty-actions">
      <Button variant="primary" onClick={() => setNewOpen(true)}>{pt(t, 'ck.newGoal')}</Button>
    </div>
  </div>
  // 没有数据/未支持时保留整页状态；正常时表是主视图，详情进右侧抽屉（route.goal 决定抽屉是否打开）。
  const drawerGoal = route.goal ? selected : undefined
  const closeDrawer = () => navigate({ page: 'cockpit' })

  return <div className="sa-cockpit-page" ref={pageRef} data-workspace={drawerGoal ? 'true' : undefined}>
    {offline ? <Banner tone="danger" title={pt(t, 'ck.banner.offline')} hint={undefined}
      action={<Button size="sm" variant="outline" onClick={() => { void reloadAll() }}>{t('retry')}</Button>} /> : null}
    {recovery ? <Banner tone="warning" title={pt(t, 'ck.recovery.title')}
      hint={pt(t, recovery.kind === 'corrupt-index' ? 'ck.recovery.corrupt' : 'ck.recovery.missing')} /> : null}
    <div className={`sa-ck2-shell sa-proto${drawerGoal ? ' sa-cockpit' : ''}`} data-workspace={drawerGoal ? 'true' : undefined}>
      {!list.data || (!goals.length && !unlinkedTickets.length) ? <div className="sa-ck-dark">{body}</div> : <GoalTable goals={goals} queue={queue}
        filter={filter ?? (goals.some(isNeeds) ? 'needs' : 'active')} compact={Boolean(drawerGoal)} onFilter={changeFilter} selectedId={drawerGoal?.id} onSelect={select}
        attentionGroups={attentionGroups} inboxError={inbox.error} inboxLoading={inbox.loading}
        onOpenAttention={openAttention} onOpenGoal={id => select(id)} onRetryInbox={() => { void inbox.reload() }}
        attentionPins={attentionPins} pinsSupported={pinsSupported} pinBusy={pinBusy} onTogglePin={togglePin}
        mergedReminders={mergedReminders} onOpenDecision={openDecision} reminderBusy={reminderBusy}
        onReadReminder={reminder => { void reminderAct(reminder, 'read') }}
        onCloseReminder={reminder => { void reminderAct(reminder, 'close') }}
        onOpenTicket={id => navigate({ page: 'cockpit', id })}
        onNew={() => { setReuseGoal(undefined); setNewOpen(true) }} />}
      {/* 抽屉常驻挂载（如 HEAD 的 GoalSheet），用 hidden 收起：切换目标只换 props，不让整棵子树重挂载。 */}
      {list.data && goals.length
        ? <aside className="sa-ck2-drawer" aria-label={pt(t, 'ck.railTitle')} hidden={!drawerGoal}>
          {drawerGoal ? <div className="sa-goal-workspace-nav">
            <Button size="sm" variant="ghost" icon={<Icon name="chevron-left" size={14} />} onClick={closeDrawer}>{pt(t, 'ck.workspace.back')}</Button>
            <span className="sa-hint">{pt(t, 'ck.workspace.title')}</span>
          </div> : null}
          <div className="sa-ck2-drawer-body">
            <GoalSheet goal={selected} route={route} queue={queue} actions={actions} onSelect={select} readAt={readAt} />
          </div>
        </aside>
        : null}
    </div>
    {openTicket ? <TicketDrawer id={route.id} goal={route.goal} run={route.run} onClose={closeTicket} /> : null}
    <NewGoalModal open={newOpen} goal={reuseGoal} onClose={() => { setNewOpen(false); setReuseGoal(undefined) }}
      onStarted={id => { void reload(); if (id) navigate({ page: 'cockpit', goal: id }) }} />
    <Modal open={Boolean(askReply)} onClose={() => setAskReply('')} title={pt(t, 'ck.ask.title')}
      description={pt(t, 'ck.ask.hint')}
      footer={<div className="sa-actions">
        <Button variant="ghost" onClick={() => setAskReply('')}>{t('close')}</Button>
        <CopyButton value={askReply} label={pt(t, 'ck.ask.copy')} />
      </div>}>
      <pre className="sa-ck-ask-text">{askReply}</pre>
    </Modal>
    {/* Portalled: the members drawer is opened from the collab chain inside the scrolling page, and its close button
        at 1440 sat outside `.sa-scroll`'s clip for hit-testing even though a real mouse could reach it. */}
    {membersOpen && surface.current
      ? createPortal(<MembersDrawer goal={selected} queue={queue} open onClose={() => setMembersOpen(false)} />, surface.current)
      : null}
    <StopModal goal={selected ?? {}} open={stopOpen} onClose={() => setStopOpen(false)} onStopped={() => { void reload() }} />
    <DeleteGoalModal goal={selected ?? {}} open={deleteOpen} onClose={() => setDeleteOpen(false)}
      onDeleted={() => { void reload() }} />
    <RangeModal goal={selected ?? {}} open={rangeOpen} onClose={() => setRangeOpen(false)} onSaved={() => reloadAll()} />
  </div>
}
