/**
 * Group notifications: what to post, and how an operator answers it in the group.
 *
 * A notification is *derived* from the durable state (`live-state.json`), never sent from the status-assignment sites
 * inside the executor: the same state is read on every pump, and the event `key` makes a repeat a no-op. Delivery is
 * at-most-once (see `outbox.js`); this module only decides what exists and what it says, so it stays pure and testable.
 *
 * The ticket short code is `T-` plus five characters of sha1, drawn from the same unambiguous alphabet as the review
 * codes (no 0/O/1/I): it is short enough to type in a group and stable across restarts. Commands are consumed before
 * intake, so a command-shaped message never becomes a new requirement.
 */
import { createHash } from 'node:crypto'
import { preview } from '../util.js'

/** Shared with the review codes: no 0/O/1/I, so a code typed from a phone is unambiguous. */
export const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
export const TICKET_CODE_LENGTH = 5
const TICKET_CODE_RE = new RegExp(`^[${CODE_ALPHABET}]{${TICKET_CODE_LENGTH}}$`)

/** One ticket id → its group-visible short code (without the `T-` prefix). */
export function ticketCode(id) {
  const digest = createHash('sha1').update(String(id ?? '')).digest()
  let code = ''
  for (let index = 0; index < TICKET_CODE_LENGTH; index += 1) code += CODE_ALPHABET[digest[index] % CODE_ALPHABET.length]
  return code
}

/** The label an operator types and reads: `T-ABC23`. */
export const ticketLabel = id => `T-${ticketCode(id)}`

/**
 * Resolve one code against the ticket store. A collision (two tickets sharing five characters) is reported instead of
 * picking one at random — acting on the wrong ticket is worse than asking for a longer id.
 */
export function resolveTicketCode(tickets, code) {
  const wanted = String(code ?? '').trim().toUpperCase().replace(/^T-/, '')
  if (!TICKET_CODE_RE.test(wanted)) return { invalid: true }
  const hits = Object.values(tickets ?? {}).filter(ticket => ticket?.id && ticketCode(ticket.id) === wanted)
  if (hits.length === 1) return { ticket: hits[0] }
  if (!hits.length) return { missing: true }
  return { ambiguous: hits.map(ticket => ticket.id) }
}

/**
 * Event types the engine may post. `review` is the evaluation-confirmation switch: it posts nothing itself, it maps to
 * `review.enabled` (all evaluations once on, none once off). `started` and `system` are off by default.
 */
export const NOTIFY_TYPES = ['review', 'intake', 'failure', 'gate', 'question', 'accept', 'merge', 'publish', 'delivered',
  'merged', 'closed', 'started', 'system', 'reminder']

export const DEFAULT_NOTIFY_TYPES = {
  review: false, intake: true, failure: true, gate: true, question: true, accept: true, merge: true, publish: true,
  delivered: true, merged: true, closed: true, started: false, system: false,
}

/** Types whose message asks the operator to act; their outbox rows carry the reply window (`notify.expireHours`). */
export const REPLY_NOTIFY_TYPES = new Set(['review', 'failure', 'gate', 'question', 'accept', 'merge', 'publish'])

/** Priority drives the quiet-hours exception: an urgent/high item is never held back. */
const PRIORITY_OF_TYPE = {
  intake: 'normal', failure: 'high', gate: 'urgent', question: 'high', accept: 'normal', merge: 'high',
  publish: 'normal', delivered: 'normal', merged: 'normal', closed: 'normal', started: 'low', system: 'high',
}

const DELIVERED_STATUSES = ['pushed', 'mr-open', 'ci-pending', 'ci-passed', 'merge-pending', 'merge-blocked', 'merged',
  'deployed', 'deploy-pending', 'deploy-failed']
const MERGED_STATUSES = ['merged', 'deployed', 'deploy-pending', 'deploy-failed']
const DIGEST_FAILURE_STATUSES = ['failed', 'ci-failed', 'deploy-failed']
const DIGEST_WAITING_STATUSES = ['gate-blocked', 'awaiting-answer', 'merge-blocked']
const DIGEST_CLOCK = /^([01]\d|2[0-3]):[0-5]\d$/
export function endedGoalIds(goals = []) {
  return new Set(goals.filter(goal => goal?.id && (goal.stopped === true || ['done', 'stopped'].includes(goal.state)))
    .map(goal => goal.id))
}

const failedAfterIntake = ticket => ticket?.goalId && ['failed', 'ci-failed', 'deploy-failed'].includes(ticket.status)

export function historicalTicket(ticket, ended) {
  return ['superseded', 'stopped'].includes(ticket?.status)
    || ended.has(ticket?.goalId || ticket?.workflow?.goalId)
}

const INTAKE_RESOLVED_TICKET_STATUSES = new Set(['closed', 'dismissed', 'merged', 'deployed', 'accepted',
  'cancelled', 'canceled', 'rejected'])

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

/** Group-visible names for the workflow lifecycle stages and legacy goal phases. */
export const STAGE_LABELS = {
  requirements: '需求', 'draft-requirements': '需求', design: '设计', 'design-solution': '设计',
  development: '开发', implement: '开发', implementation: '开发', testing: '测试', verify: '验证',
  verification: '验证', 're-verify': '复核', 're-test': '复测', review: '复核', 'review-code': '复核',
  delivery: '交付', 'pr-ready': '发布准备', bootstrap: '自举', round: '执行', active: '执行', blocked: '阻塞',
  stopped: '已停止', done: '完成', queued: '排队',
}
export const stageLabelOf = value => STAGE_LABELS[String(value ?? '')] ?? String(value ?? '')

/** Notify UI language from the live config (`notify.language`, default Chinese). */
export const resolveNotificationLang = config => (String(config?.notify?.language ?? '').toLowerCase() === 'en' ? 'en' : 'zh')

/** Trim, collapse whitespace and control characters; used by every group-facing field. */
export function collapseNotifyText(value) {
  return String(value ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Remove credentials, host-absolute paths and diff bodies from text destined for a group message. The group is a
 * shared surface: tokens and local paths must never be posted there, and a diff belongs in the panel/GitLab.
 */
export function sanitizeNotifyText(value) {
  let text = String(value ?? '')
  // Fenced diff blocks and unified diff bodies.
  text = text.replace(/```(?:diff|patch)[\s\S]*?```/gi, '[diff 已省略]')
  text = text.replace(/^(?:diff --git |@@ |--- |\+\+\+ |index [0-9a-f]{6,})[\s\S]*?(?=\n(?!diff --git |@@ |--- |\+\+\+ |index [0-9a-f]{6,}|\+|-| )|$)/gm, '[diff 已省略]')
  text = text.replace(/^(?:diff --git .*|@@ .*)$/gm, '[diff 已省略]')
  // Diff hunk lines in blocks (two or more consecutive +/- lines).
  text = text.replace(/(?:^[+-][^\n]*\n){2,}/gm, '[diff 已省略]\n')
  text = text.replace(/\[diff 已省略\](?:\s*\[diff 已省略\])+/g, '[diff 已省略]')
  // Credentials and tokens.
  text = text.replace(/(?:Authorization\s*:\s*)?Bearer\s+[A-Za-z0-9._~+\/-]+=*/gi, '[已脱敏]')
  text = text.replace(/\b(?:glpat|github_pat|ghp|sk|pk|rk|xox[baprs])[-_][A-Za-z0-9_-]{6,}\b/g, '[已脱敏]')
  text = text.replace(/\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{4,}\b/g, '[已脱敏]')
  text = text.replace(/\b(token|secret|password|passwd|api[_-]?key|access[_-]?key|private[_-]?key)\s*[:=]\s*[^\s,;]+/gi, '$1=[已脱敏]')
  text = text.replace(/([?&](?:token|key|sig|signature|password|secret|access_token|api_key)=)[^&#\s]+/gi, '$1[已脱敏]')
  text = text.replace(/\bhttps?:\/\/[^\s)\]]*:[^\s@)\]]+@[^\s)\]]+/gi, match => match.replace(/\/\/[^@]*@/, '//[已脱敏]@'))
  // Host-absolute paths (POSIX, home-relative and Windows).
  text = text.replace(/(?:^|[\s(（"'：:])(?:\/(?:Users|home|tmp|var\/folders|private\/var|private\/tmp|opt|etc|root)\/[^\s)）"'，。；;,\]]+)/g, '$1[路径]')
  text = text.replace(/(?:^|[\s(（"'：:])~\/[^\s)）"'，。；;,\]]+/g, '$1[路径]')
  text = text.replace(/(?:^|[\s(（"'：:])[A-Za-z]:\\[^\s)）"'，。；;,\]]+/g, '$1[路径]')
  text = text.replace(/\b(?:diff --git|@@ -\d+,\d+ \+\d+,\d+ @@)[^\n]*/g, '[diff 已省略]')
  return collapseNotifyText(text)
}

const clipText = (value, max) => {
  const text = String(value ?? '')
  if (text.length <= max) return text
  return `${text.slice(0, Math.max(0, max - 1))}…`
}

const escapeCell = value => collapseNotifyText(value).replace(/\|/g, '\\|')

/** English/Chinese copy for the Host-side notification template. Commands stay Chinese (parseNotifyCommand). */
const NOTICE_TEXT = {
  zh: {
    title: { reminder: '待处理决定合并提醒', intake: '已接单', failure: '执行失败', gate: '闸门未通过', question: '需要你回答', accept: '等待验收',
      merge: '合并被阻塞', publish: '改动已完成，等待发布', delivered: 'MR 已创建', merged: '已合并',
      closed: '工单已关闭', started: '开始执行', system: '来源异常', digest: '昨日概况', report: '报告摘要',
      default: '工单进展' },
    label: { goal: '目标', ticket: '工单', node: '节点', repo: '仓库', stage: '阶段', nextStep: '下一步',
      reason: '原因', gate: '闸门', output: '输出', question: '问题', mr: 'MR', uat: 'UAT', commit: '合并提交',
      source: '来源', detail: '详情', failures: '失败', waiting: '等你', conclusion: '结论', blocking: '阻塞项',
      scope: '改动范围', verification: '验证结果', links: '面板/工件链接', decisions: '新接单', merged: '已合并',
      failed: '失败', closed: '关闭', waitingCount: '等你', counts: '概况', reminderDecisions: '决定' },
    intakes: '接下来：自动执行，关键节点会在这里同步。',
    mergeManual: '到 GitLab 处理后再核对合并。',
    deliveredNext: 'CI 与合并结果会继续同步。',
    mergedNext: '部署与验收结果会继续同步。',
    panel: '完整报告请到面板查看。',
    ack: code => code ? `回复「知道了 ${code}」可静音本单的后续提示。` : '',
    retry: code => code ? `回复「重试 ${code}」重新执行，或到面板查看详情。` : '到面板查看详情。',
    gateHint: code => code ? `回复「重试 ${code}」重跑闸门，或到面板选择放行/停止。` : '到面板选择放行/停止。',
    questionHint: code => code ? `回复「回答 ${code} <你的回答>」。` : '',
    acceptHint: code => code ? `回复「验收 ${code}」或「拒绝 ${code} <原因>」。` : '',
    mergeHint: '到 GitLab 处理后再核对合并，或回复「知道了」。',
    publishHint: code => code ? `回复「发布 ${code}」创建 MR。` : '',
    digestSummary: counts => `新接单 ${counts.intake ?? 0} · 已合并 ${counts.merged ?? 0} · 失败 ${counts.failed ?? 0} · 关闭 ${counts.closed ?? 0} · 等你 ${counts.waiting ?? 0}`,
    failureItem: item => `失败：${clipText(item.title, 40)}（T-${item.ticketCode}）`,
    waitingItem: item => `等你：${clipText(item.title, 40)}（T-${item.ticketCode}）`,
    unknownStage: '未知阶段', reportAuto: '自动摘要',
  },
  en: {
    title: { reminder: 'Merged reminder: decisions waiting', intake: 'Ticket accepted', failure: 'Execution failed', gate: 'Gate failed', question: 'Answer needed',
      accept: 'Awaiting acceptance', merge: 'Merge blocked', publish: 'Changes ready to publish',
      delivered: 'MR created', merged: 'Merged', closed: 'Ticket closed', started: 'Execution started',
      system: 'Source error', digest: 'Yesterday summary', report: 'Report summary', default: 'Ticket update' },
    label: { goal: 'Goal', ticket: 'Ticket', node: 'Node', repo: 'Repository', stage: 'Stage', nextStep: 'Next step',
      reason: 'Reason', gate: 'Gate', output: 'Output', question: 'Question', mr: 'MR', uat: 'UAT',
      commit: 'Merge commit', source: 'Source', detail: 'Detail', failures: 'Failures', waiting: 'Waiting',
      conclusion: 'Conclusion', blocking: 'Blocking', scope: 'Scope of changes', verification: 'Verification',
      links: 'Panel / artifact links', decisions: 'Accepted', merged: 'Merged', failed: 'Failed', closed: 'Closed',
      waitingCount: 'Waiting for you', counts: 'Counts', reminderDecisions: 'Decisions' },
    intakes: 'Next: runs automatically; key milestones are posted here.',
    mergeManual: 'Resolve it in GitLab, then check the merge again.',
    deliveredNext: 'CI and merge results will keep syncing here.',
    mergedNext: 'Deploy and acceptance results will keep syncing here.',
    panel: 'Full report is available in the panel.',
    ack: code => code ? `Reply "知道了 ${code}" to mute later updates for this ticket.` : '',
    retry: code => code ? `Reply "重试 ${code}" to rerun, or open the panel for details.` : 'Open the panel for details.',
    gateHint: code => code ? `Reply "重试 ${code}" to rerun gates, or open the panel to approve/stop.` : 'Open the panel to approve/stop.',
    questionHint: code => code ? `Reply "回答 ${code} <answer>".` : '',
    acceptHint: code => code ? `Reply "验收 ${code}" or "拒绝 ${code} <reason>".` : '',
    mergeHint: 'Resolve it in GitLab, then check the merge again, or reply "知道了".',
    publishHint: code => code ? `Reply "发布 ${code}" to create the MR.` : '',
    digestSummary: counts => `Accepted ${counts.intake ?? 0} · Merged ${counts.merged ?? 0} · Failed ${counts.failed ?? 0} · Closed ${counts.closed ?? 0} · Waiting ${counts.waiting ?? 0}`,
    failureItem: item => `Failed: ${clipText(item.title, 40)} (T-${item.ticketCode})`,
    waitingItem: item => `Waiting: ${clipText(item.title, 40)} (T-${item.ticketCode})`,
    unknownStage: 'Unknown stage', reportAuto: 'Auto summary',
  },
}

const noticeText = lang => NOTICE_TEXT[lang === 'en' ? 'en' : 'zh']
export const noticeCopy = lang => noticeText(lang)

/**
 * Two-column plain-text table with a title and an optional reply hint. Empty fields are omitted entirely.
 * @param {{title?: any, fields?: any[], actionHint?: any, lang?: string, max?: number}} [input]
 */
export function renderNotice({ title, fields = [], actionHint = '', lang = 'zh', max = 1500 } = {}) {
  const header = `Superagent: ${clipText(sanitizeNotifyText(title), 80)}`
  const rows = []
  for (const field of Array.isArray(fields) ? fields : []) {
    if (!field) continue
    const label = sanitizeNotifyText(field.label ?? field[0] ?? '')
    const value = sanitizeNotifyText(field.value ?? field[1] ?? '')
    if (!label || !value) continue
    rows.push(`| ${escapeCell(clipText(label, 20))} | ${escapeCell(clipText(value, field.max ?? 300))} |`)
  }
  const hint = actionHint ? clipText(sanitizeNotifyText(actionHint), 240) : ''
  const footer = hint ? `\n${hint}` : ''
  let body = [header, ...rows].join('\n')
  const room = Math.max(0, max - footer.length)
  if (body.length > room) {
    const trimmed = body.slice(0, Math.max(0, room - 1))
    body = `${trimmed.replace(/\n[^\n]*$/, '')}…`
    if (!body.length) body = '…'
  }
  return `${body.slice(0, room)}${footer}`
}

function goalSummaryOf(goal) {
  return preview(String(goal?.objective ?? '').replace(/\s+/g, ' ').trim(), 160)
}

function fieldList(lang, entries) {
  const labels = noticeText(lang).label
  const out = []
  for (const [key, value, max] of entries) {
    if (value === undefined || value === null || String(value).trim() === '') continue
    out.push({ label: labels[key] ?? key, value, ...(max ? { max } : {}) })
  }
  return out
}

function noticeDataFields(event, lang) {
  const data = isObject(event?.data) ? event.data : {}
  const code = event?.ticketCode ? `T-${event.ticketCode}` : ''
  const labels = noticeText(lang).label
  const goalValue = data.goalId
    ? [data.goalId, data.goalSummary].filter(Boolean).join(' · ')
    : (data.goalSummary ?? '')
  const ticketValue = code ? [code, data.ticketSummary ?? data.title].filter(Boolean).join(' · ')
    : (data.ticketSummary ?? data.title ?? '')
  const nodeValue = data.nodeSummary
    ? [data.nodeId, data.nodeSummary].filter(Boolean).join(' · ')
    : (data.nodeId ?? '')
  const stageValue = data.stageLabel || (data.stage ? stageLabelOf(data.stage) : '')
  return {
    code, data, labels, goalValue, ticketValue, nodeValue, stageValue,
    repoValue: data.repoName ?? data.repoId ?? '',
  }
}

/**
 * Resolve the single allowed destination for a group message.
 *
 * With a goal, `goal.chatId` is authoritative: the goal must exist, be bound to a chat, belong to the same repository
 * as the ticket/caller, and the chat must be an allowed notification chat (`watchChatIds` or a `chatRepos` key).
 * Without a goal the message stays on the ticket's origin / explicit channel (direct group-message semantics), with
 * the same repository-vs-chatRepos check.
 * @param {{goal?: any, goalId?: any, ticket?: any, config?: any, repoId?: any, channelId?: any, channelType?: any}} [input]
 */
export function resolveNotifyRoute({ goal, goalId, ticket, config, repoId, channelId, channelType } = {}) {
  const octo = isObject(config?.octo) ? config.octo : {}
  const watch = Array.isArray(octo.watchChatIds) ? octo.watchChatIds.filter(id => typeof id === 'string' && id) : []
  const chatRepos = isObject(octo.chatRepos) ? octo.chatRepos : {}
  const configuredChannelType = Number(octo.channelType) || 2
  const gid = goal?.id ?? goalId ?? ticket?.goalId
  const reject = (code, reason, values = {}) => {
    const result = { ok: false, reason, values }
    result.code = code
    return result
  }
  if (gid) {
    if (!goal) {
      return reject('notify.route.goal-missing', `找不到目标 ${gid}`, { goalId: String(gid) })
    }
    const chatId = typeof goal.chatId === 'string' ? goal.chatId : ''
    if (!chatId) {
      return reject('notify.route.goal-unbound', `目标 ${gid} 未绑定通知群`, { goalId: String(gid) })
    }
    const expectedRepo = String(goal.repo ?? '').trim()
    const requestedRepo = String(repoId ?? ticket?.repoId ?? '').trim()
    if (expectedRepo && requestedRepo && requestedRepo !== expectedRepo) {
      return reject('notify.route.repo-mismatch',
        `工单仓库 ${requestedRepo} 与目标 ${gid} 的仓库 ${expectedRepo} 不一致`,
        { goalId: String(gid), repoId: requestedRepo, expectedRepoId: expectedRepo })
    }
    const mappedRepo = Object.hasOwn(chatRepos, chatId) ? String(chatRepos[chatId] ?? '') : ''
    const targetRepo = expectedRepo || requestedRepo
    if (mappedRepo && targetRepo && mappedRepo !== targetRepo) {
      return reject('notify.route.repo-mismatch',
        `通知群 ${chatId} 绑定的仓库 ${mappedRepo} 与目标仓库 ${targetRepo} 不一致`,
        { goalId: String(gid), repoId: targetRepo, expectedRepoId: mappedRepo,
          expectedChannelId: chatId, requestedChannelId: String(channelId ?? '') })
    }
    const allowed = watch.includes(chatId) || Object.hasOwn(chatRepos, chatId)
    if (!allowed) {
      return reject('notify.route.chat-not-allowed', `目标 ${gid} 的来源群 ${chatId} 不在允许通知的群列表中`,
        { goalId: String(gid), expectedChannelId: chatId, requestedChannelId: String(channelId ?? '') })
    }
    return { ok: true, channelId: chatId, channelType: configuredChannelType, source: 'goal',
      goalId: String(gid), repoId: targetRepo, expectedChannelId: chatId }
  }
  const targetChannel = String(channelId ?? ticket?.origin?.channelId ?? '').trim()
  if (!targetChannel) {
    return reject('notify.route.channel-missing', '缺少通知来源群', { ticketId: String(ticket?.id ?? '') })
  }
  const targetRepo = String(repoId ?? ticket?.repoId ?? '').trim()
  const mappedRepo = Object.hasOwn(chatRepos, targetChannel) ? String(chatRepos[targetChannel] ?? '') : ''
  if (mappedRepo && targetRepo && mappedRepo !== targetRepo) {
    return reject('notify.route.repo-mismatch',
      `通知群 ${targetChannel} 绑定的仓库 ${mappedRepo} 与工单仓库 ${targetRepo} 不一致`,
      { ticketId: String(ticket?.id ?? ''), repoId: targetRepo, expectedRepoId: mappedRepo,
        requestedChannelId: targetChannel, expectedChannelId: targetChannel })
  }
  return { ok: true, channelId: targetChannel,
    channelType: Number(channelType ?? ticket?.origin?.channelType ?? configuredChannelType) || configuredChannelType,
    source: ticket?.origin?.channelId === targetChannel ? 'origin' : 'explicit',
    repoId: targetRepo, requestedChannelId: targetChannel }
}

function repoNameOf(config, ticket) {
  const repos = Array.isArray(config?.repos) ? config.repos : []
  const repo = repos.find(entry => entry?.id === (ticket?.repoId ?? config?.defaultRepo)) ?? repos[0]
  return repo?.name ?? ticket?.repoId ?? ''
}

/** Whether the ticket changed at or after the baseline: on the first enable, old Tickets are history, not news. */
function freshSince(ticket, since) {
  if (!since) return true
  const at = String(ticket?.updatedAt ?? ticket?.createdAt ?? '')
  return Boolean(at) && at >= since
}

/**
 * Derive the notification events the current state calls for.
 *
 * `inbox` is the actionable-inbox list (engine `deriveInboxItems`) — gate/merge/accept/publish/failure are the same
 * condition the desk shows, so they must not be re-implemented here. The remaining progress events (delivered,
 * merged, closed, question, started) are not inbox items and are derived from the Ticket itself.
 *
 * @param {{
 *   state?: any,
 *   inbox?: any[],
 *   types?: Record<string, boolean>,
 *   baselineAt?: string,
 *   now?: string,
 *   config?: any,
 *   goals?: any,
 * }} options
 * @returns {any[]} events, each with `{ key, type, ticketId, ticketCode, channelId, channelType, priority, createdAt, data }`
 */
export function deriveNotifyEvents(options = {}) {
  const state = isObject(options.state) ? options.state : {}
  const inbox = Array.isArray(options.inbox) ? options.inbox : []
  const types = { ...DEFAULT_NOTIFY_TYPES, ...(isObject(options.types) ? options.types : {}) }
  const since = typeof options.baselineAt === 'string' && options.baselineAt ? options.baselineAt : undefined
  const now = options.now ?? new Date().toISOString()
  const config = options.config ?? {}
  const doc = state
  const tickets = isObject(doc.tickets) ? doc.tickets : {}
  const runs = Array.isArray(doc.runs) ? doc.runs : []
  const events = []
  const seen = new Set()
  const goalsProvided = Array.isArray(options.goals) || isObject(options.goals)
  const goals = new Map()
  for (const goal of Array.isArray(options.goals) ? options.goals : Object.values(isObject(options.goals) ? options.goals : {})) {
    if (goal?.id) goals.set(String(goal.id), goal)
  }
  const ended = endedGoalIds([...goals.values()])
  const goalOf = ticket => (ticket?.goalId ? goals.get(String(ticket.goalId)) : undefined)

  const eventData = ticket => {
    if (!ticket) return {}
    const goal = goalOf(ticket)
    const workflow = isObject(ticket.workflow) ? ticket.workflow : {}
    const node = isObject(workflow.node) ? workflow.node : {}
    const nodeId = workflow.nodeId ?? node.id ?? ''
    const stage = String(workflow.lifecycleStage ?? node.lifecycleStage ?? goal?.phase ?? '')
    const nodeSummary = String(workflow.nodeSummary ?? ticket.body ?? '').slice(0, 160)
    return {
      goalId: String(ticket.goalId ?? goal?.id ?? ''),
      goalSummary: goalSummaryOf(goal),
      goalObjective: goalSummaryOf(goal),
      ticketSummary: String(ticket.title ?? ticket.id ?? ''),
      nodeId: String(nodeId),
      nodeSummary,
      stage,
      stageLabel: stage ? stageLabelOf(stage) : '',
      repoId: String(ticket.repoId ?? goal?.repo ?? ''),
    }
  }

  const push = (event) => {
    if (!event?.key || seen.has(event.key)) return
    seen.add(event.key)
    const ticket = event.ticketId ? tickets[event.ticketId] : undefined
    const enriched = ticket ? eventData(ticket) : {}
    const data = { ...enriched, ...(isObject(event.data) ? event.data : {}) }
    if (ticket && !data.repoName) data.repoName = repoNameOf(config, ticket)
    const meta = ticket
      ? { goalId: event.goalId ?? ticket.goalId, repoId: event.repoId ?? ticket.repoId }
      : {}
    events.push({ createdAt: now, expectsReply: REPLY_NOTIFY_TYPES.has(event.type), ...event, ...meta, data })
  }
  const channelOf = ticket => {
    const configuredType = Number(config.octo?.channelType) || 2
    if (ticket?.goalId) {
      const goal = goalOf(ticket)
      if (goal) {
        const chatId = typeof goal.chatId === 'string' ? goal.chatId : ''
        if (!chatId) return undefined
        return { channelId: chatId, channelType: configuredType }
      }
      // Goals not supplied by callers (legacy tests/direct callers): keep the ticket origin so the send guard can
      // still see and reject a dangling goal reference instead of silently dropping it.
      if (goalsProvided) {
        const channelId = typeof ticket.origin?.channelId === 'string' ? ticket.origin.channelId : ''
        return channelId ? { channelId, channelType: Number(ticket.origin?.channelType) || configuredType } : undefined
      }
    }
    const channelId = ticket?.origin?.channelId
    return typeof channelId === 'string' && channelId
      ? { channelId, channelType: Number(ticket.origin.channelType) || configuredType }
      : undefined
  }
  const enabled = type => types[type] !== false
  const runOf = ticket => runs.find(run => run?.id === ticket?.runId)
    ?? runs.filter(run => run?.ticketId === ticket?.id)
      .sort((left, right) => String(right.startedAt ?? '').localeCompare(String(left.startedAt ?? '')))[0]

  // 1. Intake: a Decision that opened a Ticket, with the accepted title, so "did it recognise my request?" is answered.
  for (const decision of Object.values(isObject(doc.decisions) ? doc.decisions : {})) {
    if (decision?.kind !== 'accept' || !decision.ticketId || !enabled('intake')) continue
    if (since && String(decision.at ?? '') < since) continue
    const ticket = tickets[decision.ticketId]
    if (!ticket || historicalTicket(ticket, ended)) continue
    if (failedAfterIntake(ticket)) continue
    if (INTAKE_RESOLVED_TICKET_STATUSES.has(String(ticket.status ?? '').toLowerCase()) || ticket.links?.acceptance) continue
    const channel = channelOf(ticket)
    if (!channel) continue
    push({
      key: `intake:${decision.id}`,
      type: 'intake',
      decisionKey: `intake:${decision.id}`,
      ticketId: ticket.id,
      ticketCode: ticketCode(ticket.id),
      priority: PRIORITY_OF_TYPE.intake,
      ...channel,
      data: { title: String(ticket.title ?? ticket.id), repoName: repoNameOf(config, ticket),
        decisionId: String(decision.id), decisionKind: 'accept' },
    })
  }

  // 2. Conditions the desk already derives: gate / merge / accept / publish / failure. One notification per episode;
  //    the inbox dedupeKey already carries the run/MR head that makes "the same problem" recognisable.
  const INBOX_TYPES = { gate: 'gate', merge: 'merge', accept: 'accept', publish: 'publish', failure: 'failure' }
  for (const item of inbox) {
    const type = INBOX_TYPES[item?.kind]
    if (!type || !enabled(type) || !item.dedupeKey) continue
    const ticketId = item.refs?.ticketId
    const ticket = ticketId ? tickets[ticketId] : undefined
    if (!ticket || historicalTicket(ticket, ended)) continue
    const channel = channelOf(ticket)
    if (!channel) continue
    if (!freshSince(ticket, since)) continue
    const run = runOf(ticket)
    const mr = ticket.links?.mergeRequest ?? {}
    const uat = ticket.links?.deployment?.uat
    push({
      key: `inbox:${item.dedupeKey}`,
      type,
      decisionKey: `inbox:${item.dedupeKey}`,
      ticketId,
      ticketCode: ticketCode(ticketId),
      priority: item.priority === 'urgent' ? 'urgent' : item.priority === 'high' ? 'high' : PRIORITY_OF_TYPE[type],
      ...channel,
      data: {
        title: String(ticket.title ?? ticketId),
        repoName: repoNameOf(config, ticket),
        summary: String(item.summary ?? ''),
        error: String(run?.error ?? ''),
        gate: String(ticket.pendingGate?.name ?? ''),
        gateOutput: String(ticket.pendingGate?.outputTail ?? ''),
        reason: String(ticket.links?.autoMerge?.error ?? ticket.links?.autoMerge?.reason ?? ''),
        mrUrl: String(mr.webUrl ?? ''),
        uatUrl: String(uat?.url ?? ''),
        question: String(ticket.pendingQuestion?.question ?? ticket.pendingQuestion ?? ''),
        runId: String(ticket.runId ?? run?.id ?? ''),
        decisionDedupeKey: String(item.dedupeKey),
        decisionKind: type,
      },
    })
  }

  // 3. Progress events the desk does not show.
  for (const ticket of Object.values(tickets)) {
    if (!ticket?.id) continue
    const channel = channelOf(ticket)
    if (!channel) continue
    const fresh = freshSince(ticket, since)
    if (!fresh) continue
    const run = runOf(ticket)
    const mr = ticket.links?.mergeRequest ?? {}
    const code = ticketCode(ticket.id)
    const data = {
      title: String(ticket.title ?? ticket.id),
      repoName: repoNameOf(config, ticket),
      mrUrl: String(mr.webUrl ?? ''),
      uatUrl: String(ticket.links?.deployment?.uat?.url ?? ''),
      commit: String(mr.mergeCommitSha ?? mr.sha ?? mr.headSha ?? ticket.links?.commit ?? ''),
      runId: String(ticket.runId ?? run?.id ?? ''),
      status: String(ticket.status ?? ''),
    }

    if (enabled('delivered') && DELIVERED_STATUSES.includes(ticket.status) && mr.iid) {
      push({
        key: `delivered:${ticket.id}:${mr.iid}:${mr.headSha ?? mr.sha ?? ticket.links?.commit ?? 'none'}`,
        type: 'delivered', ticketId: ticket.id, ticketCode: code, priority: PRIORITY_OF_TYPE.delivered, ...channel, data,
      })
    }
    const mergedAt = mr.state === 'merged' || MERGED_STATUSES.includes(ticket.status)
    if (enabled('merged') && mergedAt && (mr.iid || ticket.links?.commit)) {
      push({
        key: `merged:${ticket.id}:${mr.mergeCommitSha ?? mr.sha ?? mr.headSha ?? ticket.links?.commit ?? 'none'}`,
        type: 'merged', ticketId: ticket.id, ticketCode: code, priority: PRIORITY_OF_TYPE.merged, ...channel, data,
      })
    }
    if (enabled('closed') && ticket.status === 'closed') {
      push({
        key: `closed:${ticket.id}:${data.runId || 'none'}`,
        type: 'closed', ticketId: ticket.id, ticketCode: code, priority: PRIORITY_OF_TYPE.closed, ...channel,
        data: { ...data, error: String(run?.error ?? '') },
      })
    }
    if (enabled('started') && ticket.status === 'working') {
      push({
        key: `started:${ticket.id}:${data.runId || 'none'}`,
        type: 'started', ticketId: ticket.id, ticketCode: code, priority: PRIORITY_OF_TYPE.started, ...channel, data,
      })
    }
    const question = String(ticket.pendingQuestion?.question ?? ticket.pendingQuestion ?? '')
    if (enabled('question') && ticket.status === 'awaiting-answer' && !historicalTicket(ticket, ended)) {
      push({
        key: `question:${ticket.id}:${data.runId || 'none'}`,
        type: 'question', ticketId: ticket.id, ticketCode: code, priority: PRIORITY_OF_TYPE.question, ...channel,
        data: { ...data, question },
      })
    }
  }

  // 4. Daily digest: one summary per source group, after the configured local time, keyed by the local day.
  for (const event of deriveDigestEvents({ state, config, now })) push(event)

  // 5. Broken sources: one per source per day, into the first watched group. Off by default; the durable source id is
  //    enough to find it again in the panel, and a per-day key stops an unreachable GitLab from flooding the group.
  if (enabled('system')) {
    const day = String(now).slice(0, 10)
    const channelId = Array.isArray(config.octo?.watchChatIds) ? config.octo.watchChatIds[0] : undefined
    for (const item of inbox) {
      if (item?.kind !== 'source' || !item.refs?.sourceId || !channelId) continue
      push({
        key: `system:${item.refs.sourceId}:${day}`,
        type: 'system',
        ticketId: undefined,
        ticketCode: '',
        priority: PRIORITY_OF_TYPE.system,
        channelId,
        channelType: Number(config.octo?.channelType) || 2,
        data: { title: String(item.title ?? item.refs.sourceId), summary: String(item.summary ?? '') },
      })
    }
  }
  return events
}

const pad2 = value => String(value).padStart(2, '0')

/** Local calendar day, the digest's once-a-day key: `2026-12-01`. */
export function localDayKey(date = new Date()) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
}

/**
 * One daily summary per source group, not per Ticket: yesterday's volume in four numbers, plus the two failures and
 * two waiting Tickets that still need a person. Pure, and silent until `notify.digest.enabled` is on and the local
 * clock has passed the configured time. Enqueued through the same outbox, so the day key makes it once-a-day even
 * across restarts.
 *
 * @param {{ state?: any, config?: any, now?: string }} options
 * @returns {any[]}
 */
export function deriveDigestEvents(options = {}) {
  const config = isObject(options.config) ? options.config : {}
  const digest = config.notify?.digest
  if (!isObject(digest) || digest.enabled !== true) return []
  const now = new Date(options.now ?? Date.now())
  if (Number.isNaN(now.getTime())) return []
  const time = DIGEST_CLOCK.test(String(digest.time ?? '')) ? String(digest.time) : '09:00'
  const [hour, minute] = time.split(':').map(Number)
  if (now.getHours() * 60 + now.getMinutes() < hour * 60 + minute) return []
  const state = isObject(options.state) ? options.state : {}
  const tickets = isObject(state.tickets) ? state.tickets : {}
  const decisions = isObject(state.decisions) ? state.decisions : {}
  const day = localDayKey(now)
  const since = now.getTime() - 86_400_000
  const within = value => {
    const at = Date.parse(String(value ?? ''))
    return Number.isFinite(at) && at >= since && at <= now.getTime()
  }
  const channels = []
  const addChannel = (channelId, channelType) => {
    if (typeof channelId !== 'string' || !channelId) return
    if (channels.some(entry => entry.channelId === channelId)) return
    channels.push({ channelId, channelType: Number(channelType) || Number(config.octo?.channelType) || 2 })
  }
  for (const channelId of Array.isArray(config.octo?.watchChatIds) ? config.octo.watchChatIds : []) addChannel(channelId)
  for (const ticket of Object.values(tickets)) addChannel(ticket?.origin?.channelId, ticket?.origin?.channelType)

  const events = []
  for (const channel of channels) {
    const mine = Object.values(tickets).filter(ticket => ticket?.origin?.channelId === channel.channelId)
    const intake = Object.values(decisions)
      .filter(decision => decision?.kind === 'accept' && within(decision.at)
        && tickets[decision.ticketId]?.origin?.channelId === channel.channelId).length
    const merged = mine.filter(ticket => within(ticket.updatedAt)
      && (ticket.links?.mergeRequest?.state === 'merged' || MERGED_STATUSES.includes(ticket.status))).length
    const failed = mine.filter(ticket => within(ticket.updatedAt) && DIGEST_FAILURE_STATUSES.includes(ticket.status))
    const closed = mine.filter(ticket => ticket.status === 'closed' && within(ticket.updatedAt)).length
    const waiting = mine.filter(ticket => DIGEST_WAITING_STATUSES.includes(ticket.status))
    const total = intake + merged + failed.length + closed + waiting.length
    if (!total) continue
    events.push({
      key: `digest:${channel.channelId}:${day}`,
      type: 'digest',
      ticketId: undefined,
      ticketCode: '',
      priority: 'low',
      ...channel,
      createdAt: now.toISOString(),
      data: {
        date: day,
        counts: { intake, merged, failed: failed.length, closed, waiting: waiting.length },
        failures: failed.slice(0, 2).map(ticket => ({
          ticketCode: ticketCode(ticket.id), title: String(ticket.title ?? ticket.id),
        })),
        waitingList: waiting.slice(0, 2).map(ticket => ({
          ticketCode: ticketCode(ticket.id), title: String(ticket.title ?? ticket.id),
        })),
      },
    })
  }
  return events
}

/** Clip one line for a group message: the whole document belongs in the panel, not in the group. */
const clip = (value, max) => preview(String(value ?? '').replace(/\s+/g, ' ').trim(), max)

const NEXT_STEP = {
  intake: { zh: '自动执行，关键节点会在这里同步。', en: 'Runs automatically; key milestones are posted here.' },
  failure: { zh: '重试或到面板查看详情。', en: 'Retry or open the panel for details.' },
  gate: { zh: '重试闸门，或在面板选择放行/停止。', en: 'Rerun gates or approve/stop in the panel.' },
  question: { zh: '在群里回复答案，或到面板处理。', en: 'Answer in the group or handle it in the panel.' },
  accept: { zh: '验收或拒绝，或到面板查看 MR/UAT。', en: 'Accept/reject, or inspect MR/UAT in the panel.' },
  merge: { zh: '到 GitLab 处理后核对合并。', en: 'Resolve in GitLab, then check the merge again.' },
  publish: { zh: '回复发布命令创建 MR。', en: 'Reply with the publish command to create the MR.' },
  delivered: { zh: '等待 CI 与合并结果。', en: 'Waiting for CI and merge results.' },
  merged: { zh: '等待部署与验收结果。', en: 'Waiting for deploy and acceptance.' },
  closed: { zh: '到面板查看关闭原因。', en: 'Open the panel for the close reason.' },
  started: { zh: '等待执行结果。', en: 'Waiting for execution results.' },
  report: { zh: '到面板查看完整报告与工件。', en: 'Open the panel for the full report and artifact.' },
  system: { zh: '到面板检查来源配置。', en: 'Check source configuration in the panel.' },
}

/** Render one notification as a title plus a two-column plain-text field table (and reply hint). */
export function renderNotification(event, options = {}) {
  const lang = options?.lang === 'en' ? 'en' : options?.lang === 'zh' ? 'zh' : (event?.lang === 'en' ? 'en' : 'zh')
  const text = noticeText(lang)
  const code = event?.ticketCode ? `T-${event.ticketCode}` : ''
  const data = isObject(event?.data) ? event.data : {}
  const type = String(event?.type ?? 'default')
  const title = text.title[type] ?? text.title.default
  const f = noticeDataFields(event, lang)
  const labels = text.label
  let fields = []
  let actionHint = ''

  if (type === 'digest') {
    const counts = isObject(data.counts) ? data.counts : {}
    const failures = Array.isArray(data.failures) ? data.failures
      .map(item => text.failureItem(item)).join('；') : ''
    const waiting = Array.isArray(data.waitingList) ? data.waitingList
      .map(item => text.waitingItem(item)).join('；') : ''
    fields = fieldList(lang, [
      ['counts', text.digestSummary(counts), 220],
      ['failures', failures, 300],
      ['waiting', waiting, 300],
    ])
    actionHint = lang === 'en' ? 'Open the panel for details.' : '详情到面板查看。'
    return renderNotice({ title: `${title} ${data.date ?? ''}`.trim(), fields, actionHint, lang })
  }
  if (type === 'system') {
    fields = fieldList(lang, [
      ['source', data.title, 120],
      ['detail', data.summary, 260],
      ['nextStep', NEXT_STEP.system[lang], 160],
    ])
    return renderNotice({ title, fields, actionHint: '', lang })
  }
  if (type === 'reminder') {
    const decisions = Array.isArray(event?.decisions) ? event.decisions
      : Array.isArray(data.decisions) ? data.decisions : []
    const lines = decisions.map((entry, index) => {
      const ticket = entry?.ticketCode ? ` (T-${entry.ticketCode})` : ''
      const path = entry?.path ? ` · ${entry.path}` : ''
      return `${index + 1}. ${entry?.title || entry?.decisionKey || '?'}${ticket}${path}`
    }).join('\n')
    const note = lang === 'en'
      ? 'Reading or closing this reminder does not authorize any decision; handle each decision through its original path.'
      : '已读或关闭本提醒不授权任何决定；请逐项通过原路径处理。'
    fields = fieldList(lang, [
      ['reminderDecisions', lines, 900],
      ['nextStep', note, 240],
    ])
    return renderNotice({ title, fields, actionHint: '', lang })
  }

  fields = fieldList(lang, [
    ['goal', f.goalValue, 220],
    ['ticket', f.ticketValue, 180],
    ['node', f.nodeValue, 180],
    ['stage', f.stageValue, 60],
    ['repo', f.repoValue, 80],
  ])
  const extra = []
  let next = NEXT_STEP[type]?.[lang] ?? ''
  switch (type) {
    case 'intake':
      actionHint = text.ack(code)
      break
    case 'failure':
      extra.push(['reason', data.error || data.summary, 220])
      actionHint = text.retry(code)
      break
    case 'gate':
      extra.push(['gate', data.gate, 80])
      extra.push(['output', String(data.gateOutput ?? '').split(/\r?\n/).filter(Boolean).at(-1), 180])
      actionHint = text.gateHint(code)
      break
    case 'question':
      extra.push(['question', data.question, 300])
      actionHint = text.questionHint(code)
      break
    case 'accept':
      extra.push(['mr', data.mrUrl, 240])
      extra.push(['uat', data.uatUrl, 240])
      actionHint = text.acceptHint(code)
      break
    case 'merge':
      extra.push(['reason', data.reason, 220])
      actionHint = text.mergeHint
      break
    case 'publish':
      actionHint = text.publishHint(code)
      break
    case 'delivered':
      extra.push(['mr', data.mrUrl, 240])
      break
    case 'merged':
      extra.push(['mr', data.mrUrl, 240])
      extra.push(['commit', data.commit ? String(data.commit).slice(0, 12) : '', 40])
      break
    case 'closed':
      extra.push(['reason', data.error, 220])
      break
    case 'default':
      extra.push(['detail', data.summary, 220])
      break
  }
  fields = fields.concat(fieldList(lang, extra))
  fields = fields.concat(fieldList(lang, [['nextStep', next, 160]]))
  return renderNotice({ title, fields, actionHint, lang })
}

/* ---------- attention priority: deterministic sort, pins and merged reminders ---------- */

/** Code-point ordering; deliberately not localeCompare, which depends on the host locale. */
export function compareCodePoints(left, right) {
  const a = String(left ?? '')
  const b = String(right ?? '')
  return a === b ? 0 : a < b ? -1 : 1
}

/** Frozen impact levels: 0 blocks the goal, 1 blocks a workflow node, 2 blocks a Ticket, 3 non-blocking diagnostic. */
export function attentionImpactOf(item) {
  const explicit = Number(item?.impact)
  if (Number.isFinite(explicit) && explicit >= 0 && explicit <= 3) return explicit
  if (item?.kind === 'compliance') return 3
  if (item?.scope === 'goal') return 0
  if (item?.scope === 'node') return 1
  return 2
}

/** Valid waiting-since timestamp in ms; missing or unparseable values sort last (never become epoch 0). */
export function attentionSinceMs(item) {
  const raw = item?.since ?? item?.createdAt ?? item?.updatedAt ?? null
  const ms = typeof raw === 'number' ? raw : (typeof raw === 'string' && raw.trim() !== '' ? Date.parse(raw) : NaN)
  return Number.isFinite(ms) && ms > 0 ? ms : Number.POSITIVE_INFINITY
}

/** Stable identity for ordering ties; callers supply the stable key. */
export function attentionStableKey(item) {
  return String(item?.key ?? item?.dedupeKey ?? item?.id ?? '')
}

/**
 * Pure attention ordering: pinned first, then impact, then waiting start (missing/invalid last), then code-point key.
 * @param {any[]} items
 * @param {{pins?: Iterable<string>}} [options]
 */
export function sortAttentionItems(items = [], { pins = [] } = {}) {
  const pinned = new Set(pins ?? [])
  return [...(Array.isArray(items) ? items : [])].sort((left, right) => {
    const leftPin = pinned.has(attentionStableKey(left)) ? 0 : 1
    const rightPin = pinned.has(attentionStableKey(right)) ? 0 : 1
    if (leftPin !== rightPin) return leftPin - rightPin
    const impact = attentionImpactOf(left) - attentionImpactOf(right)
    if (impact !== 0) return impact
    const leftSince = attentionSinceMs(left)
    const rightSince = attentionSinceMs(right)
    if (leftSince !== rightSince) return leftSince < rightSince ? -1 : 1
    return compareCodePoints(attentionStableKey(left), attentionStableKey(right))
  })
}

/** The read-only reference a reminder holds: identity, source location, opening path — never an authorization token. */
function decisionRefOf(event) {
  const data = isObject(event?.data) ? event.data : {}
  const source = String(event?.decisionKey ?? '').startsWith('intake:') ? 'intake' : 'inbox'
  const goalId = event?.goalId ? String(event.goalId) : ''
  const ticketId = event?.ticketId ? String(event.ticketId) : ''
  return {
    decisionKey: String(event?.decisionKey ?? event?.key ?? ''),
    source,
    ...(source === 'intake' ? { decisionId: String(data.decisionId ?? '') }
      : { dedupeKey: String(data.decisionDedupeKey ?? String(event?.decisionKey ?? '').replace(/^inbox:/, '')) }),
    kind: String(event?.type ?? data.decisionKind ?? ''),
    ticketId,
    ticketCode: String(event?.ticketCode ?? ''),
    goalId,
    title: String(data.title ?? ticketId ?? ''),
    path: goalId ? `goal:${goalId}:${event?.decisionKey ?? ''}` : (ticketId ? `ticket:${ticketId}:${event?.decisionKey ?? ''}` : String(event?.decisionKey ?? '')),
  }
}

/**
 * Group new actionable decisions by route anchor into one reminder. Single decisions keep their original event shape;
 * two or more become one `reminder` event whose key is hashed from the sorted member decision keys (stable across
 * partial handling). Keys already in seenKeys / seenDecisionKeys are skipped, which is the idempotency barrier.
 */
export function mergeReminderEvents(events = [], { seenKeys = [], seenDecisionKeys = [], types = {} } = {}) {
  const knownKeys = new Set(seenKeys ?? [])
  const knownDecisions = new Set(seenDecisionKeys ?? [])
  const fresh = []
  for (const event of Array.isArray(events) ? events : []) {
    if (!event?.key || knownKeys.has(event.key)) continue
    if (types && types[event.type] === false) continue
    if (event.decisionKey) {
      if (knownDecisions.has(event.decisionKey)) continue
      if (fresh.some(entry => entry.decisionKey === event.decisionKey)) continue
      knownDecisions.add(event.decisionKey)
      knownKeys.add(event.key)
      fresh.push(event)
      continue
    }
    knownKeys.add(event.key)
    fresh.push(event)
  }
  const groups = new Map()
  const singles = []
  for (const event of fresh) {
    if (!event.decisionKey) { singles.push(event); continue }
    const anchor = [event.channelId ?? '', event.channelType ?? '', event.goalId ?? '', event.ticketId ?? ''].join('|')
    if (!groups.has(anchor)) groups.set(anchor, [])
    groups.get(anchor).push(event)
  }
  const out = [...singles]
  for (const members of groups.values()) {
    if (members.length === 1) {
      const event = members[0]
      const ref = decisionRefOf(event)
      out.push({ ...event, decisionKeys: [ref.decisionKey], decisions: [ref] })
      continue
    }
    const decisions = members.map(decisionRefOf).sort((a, b) => compareCodePoints(a.decisionKey, b.decisionKey))
    const decisionKeys = decisions.map(item => item.decisionKey)
    const digest = createHash('sha1').update(decisionKeys.join('\n')).digest('hex').slice(0, 16)
    const priority = members.some(item => item.priority === 'urgent') ? 'urgent'
      : members.some(item => item.priority === 'high') ? 'high' : 'normal'
    const first = members[0]
    out.push({
      key: `reminder:${digest}`,
      type: 'reminder',
      priority,
      expectsReply: true,
      ...(first.channelId ? { channelId: first.channelId } : {}),
      ...(first.channelType ? { channelType: first.channelType } : {}),
      ...(first.goalId ? { goalId: first.goalId } : {}),
      ...(first.ticketId ? { ticketId: first.ticketId } : {}),
      ...(first.ticketCode ? { ticketCode: first.ticketCode } : {}),
      decisionKeys,
      decisions,
      data: { title: decisions.map(item => item.title).filter(Boolean).join('；').slice(0, 200), decisions },
    })
  }
  return out
}

const RESOLVED_DECISION_STATUSES = new Set(['resolved', 'closed', 'done', 'consumed', 'rejected', 'handled'])
function reminderDecisionStatus(ref, { state, inbox, now, ended }) {
  if (ended.has(ref.goalId) || historicalTicket(state?.tickets?.[ref.ticketId], ended)) return 'resolved'
  const nowMs = Date.parse(now) || Date.now()
  if (ref.source === 'inbox') {
    const item = (Array.isArray(inbox) ? inbox : []).find(entry =>
      (entry?.dedupeKey && entry.dedupeKey === ref.dedupeKey) || entry?.dedupeKey === String(ref.decisionKey ?? '').replace(/^inbox:/, '')
      || `inbox:${entry?.dedupeKey ?? ''}` === ref.decisionKey)
    if (!item || item.resolvedAt || ended.has(item.refs?.goalId) || historicalTicket(state?.tickets?.[item.refs?.ticketId], ended)) return 'resolved'
    const expires = Date.parse(item.expiresAt ?? '')
    if (Number.isFinite(expires) && expires <= nowMs) return 'expired'
    return 'pending'
  }
  const decision = isObject(state?.decisions) ? state.decisions[ref.decisionId] : undefined
  if (!decision) return 'resolved'
  if (decision.resolvedAt || RESOLVED_DECISION_STATUSES.has(String(decision.status ?? ''))) return 'resolved'
  const ticketId = String(ref.ticketId || decision.ticketId || '')
  if (ticketId) {
    const ticket = isObject(state?.tickets) ? state.tickets[ticketId] : undefined
    if (!ticket || historicalTicket(ticket, ended)) return 'resolved'
    // In a workflow, a failed attempt already passed intake. Keep its actionable failure path only.
    if (ref.source === 'intake' && failedAfterIntake(ticket)) return 'resolved'
    if (INTAKE_RESOLVED_TICKET_STATUSES.has(String(ticket.status ?? '').toLowerCase()) || ticket.links?.acceptance) return 'resolved'
  }
  const expires = Date.parse(decision.expiresAt ?? '')
  if (Number.isFinite(expires) && expires <= nowMs) return 'expired'
  return 'pending'
}

/**
 * Live read model of merged reminders: reminder rows from outbox + current decision status projected from the
 * original ledgers. readAt/closedAt never influence decision status; handled/expired decisions drop out of the view.
 */
/** @param {{notify?: any, state?: any, inbox?: any, goals?: any[], now?: string}} [options] */
export function projectReminders({ notify, state, inbox, goals, now = new Date().toISOString() } = {}) {
  const items = Array.isArray(notify?.items) ? notify.items : []
  const ended = endedGoalIds(goals)
  const out = []
  for (const row of items) {
    if (!Array.isArray(row?.decisions) || row.decisions.length === 0) continue
    if (row.status === 'dropped' || row.status === 'seeded') continue
    if (row.reminder?.closedAt) continue
    const pending = row.decisions
      .map(ref => ({ ...ref, status: reminderDecisionStatus(ref, { state, inbox, now, ended }) }))
      .filter(ref => ref.status === 'pending')
    if (!pending.length) continue
    out.push({
      id: row.id,
      key: row.key,
      type: row.type,
      status: row.status,
      channelId: row.channelId,
      channelType: row.channelType,
      priority: row.priority,
      createdAt: row.createdAt,
      readAt: row.reminder?.readAt ?? null,
      closedAt: row.reminder?.closedAt ?? null,
      decisions: pending,
    })
  }
  return out.sort((left, right) => compareCodePoints(left.key, right.key))
}

/* ---------- report summary + routing migration ---------- */

const parseStructuredReport = reportText => {
  const matches = [...String(reportText ?? '').matchAll(/```json\s*([\s\S]*?)```/gi)]
  for (let index = matches.length - 1; index >= 0; index -= 1) {
    try {
      const value = JSON.parse(matches[index][1])
      if (isObject(value)) return value
    } catch { /* not JSON, keep scanning */ }
  }
  return undefined
}

const reportValue = value => {
  if (value === undefined || value === null) return ''
  if (Array.isArray(value)) {
    return value.map(item => {
      if (typeof item === 'string' || typeof item === 'number') return String(item)
      if (isObject(item)) return String(item.summary ?? item.title ?? item.text ?? item.path ?? item.id ?? item.code ?? JSON.stringify(item))
      return String(item)
    }).filter(Boolean).join('；')
  }
  if (isObject(value)) {
    return Object.entries(value).map(([key, item]) => `${key}: ${reportValue(item)}`).filter(Boolean).join('；')
  }
  return String(value)
}

const firstParagraph = (text, max = 240) => {
  const withoutJson = String(text ?? '').replace(/```[\s\S]*?```/g, ' ').replace(/^#{1,6}\s+.*$/gm, ' ')
  const paragraph = withoutJson.split(/\n\s*\n/).map(value => value.replace(/\s+/g, ' ').trim())
    .find(value => value.length >= 8) ?? withoutJson.replace(/\s+/g, ' ').trim()
  return clip(paragraph, max)
}

/**
 * Condense a worker report into the fields a group message needs: conclusion, blockers, scope, verification and
 * links. Parses the trailing structured JSON when present; falls back to the first useful paragraph.
 * @param {{reportText?: any, text?: any, ticket?: any, goal?: any, run?: any, artifactRef?: any, panelRef?: any}} [input]
 */
export function summarizeReport({ reportText, text, ticket, goal, run, artifactRef, panelRef } = {}) {
  const body = String(reportText ?? text ?? ticket?.links?.report?.text ?? '')
  const structured = parseStructuredReport(body)
  const conclusionRaw = structured?.conclusion ?? structured?.verdict ?? structured?.summary ?? structured?.result
    ?? (Array.isArray(structured?.method) ? structured.method.join('；') : '')
  const conclusion = reportValue(conclusionRaw) || firstParagraph(body)
  const blocking = reportValue(structured?.blocking ?? structured?.blockers ?? structured?.risks ?? structured?.openQuestions)
  const scope = reportValue(structured?.scope ?? structured?.changes ?? structured?.changedFiles ?? structured?.files ?? structured?.layers)
  const verification = reportValue(structured?.verification ?? structured?.checks ?? structured?.tests ?? structured?.gates ?? structured?.evidenceRefs)
  const code = ticket?.id ? ticketLabel(ticket.id) : ''
  const ticketId = ticket?.id ?? ''
  const goalId = goal?.id ?? ticket?.goalId ?? ''
  const links = []
  if (panelRef) links.push(String(panelRef))
  else if (ticketId) links.push(`#sa=${encodeURIComponent(JSON.stringify({ page: 'cockpit', id: ticketId }))}`)
  if (artifactRef) {
    const cleanRef = String(artifactRef).replace(/^.*[\\/]/, '')
    links.push(goalId ? `workflow/${goalId}/artifacts/${cleanRef}` : `artifacts/${cleanRef}`)
  } else if (Array.isArray(structured?.artifacts) && structured.artifacts.length) {
    for (const entry of structured.artifacts.slice(0, 3)) {
      const ref = typeof entry === 'string' ? entry : entry?.ref ?? entry?.artifactRef ?? entry?.path
      if (ref) links.push(String(ref))
    }
  }
  const runStatus = String(ticket?.status ?? run?.status ?? '')
  return {
    conclusion: clip(sanitizeNotifyText(conclusion), 320) || (runStatus ? `状态：${runStatus}` : ''),
    blocking: clip(sanitizeNotifyText(blocking), 240),
    scope: clip(sanitizeNotifyText(scope), 240),
    verification: clip(sanitizeNotifyText(verification), 240),
    links: clip(sanitizeNotifyText(links.join(' · ')), 300),
    ticketId, goalId, ticketCode: ticket?.id ? ticketCode(ticket.id) : '',
    code, autoSummary: !structured || !conclusionRaw,
    status: runStatus,
  }
}

/** @param {{reportText?: any, text?: any, ticket?: any, goal?: any, run?: any, artifactRef?: any, panelRef?: any, lang?: string, config?: any}} [input] */
export function renderReportNotice({ reportText, text, ticket, goal, run, artifactRef, panelRef, lang = 'zh', config } = {}) {
  const summary = summarizeReport({ reportText, text, ticket, goal, run, artifactRef, panelRef })
  const copy = noticeText(lang)
  const labels = copy.label
  const data = isObject(ticket?.workflow) ? ticket.workflow : {}
  const workflow = isObject(ticket?.origin?.workflow) ? ticket.origin.workflow : data
  const nodeId = workflow.nodeId ?? workflow.node?.id ?? ''
  const nodeSummary = workflow.nodeSummary ?? ''
  const stage = workflow.lifecycleStage ?? workflow.node?.lifecycleStage ?? goal?.phase ?? ''
  const title = summary.autoSummary && lang === 'zh' ? `${copy.title.report}（${copy.reportAuto}）` : copy.title.report
  const fields = fieldList(lang, [
    ['goal', [summary.goalId ?? goal?.id ?? '', goalSummaryOf(goal)].filter(Boolean).join(' · '), 220],
    ['ticket', [summary.code, String(ticket?.title ?? ticket?.id ?? '')].filter(Boolean).join(' · '), 180],
    ['node', [nodeId, nodeSummary].filter(Boolean).join(' · '), 180],
    ['stage', stage ? stageLabelOf(stage) : '', 60],
    ['repo', repoNameOf(config ?? { ...(goal ?? {}) }, ticket ?? {}), 80],
    ['conclusion', summary.conclusion, 320],
    ['blocking', summary.blocking, 240],
    ['scope', summary.scope, 240],
    ['verification', summary.verification, 240],
    ['links', summary.links, 300],
  ])
  return renderNotice({ title, fields, actionHint: copy.panel, lang })
}

const TERMINAL_TICKET_STATUSES = new Set(['closed', 'dismissed', 'merged', 'deployed', 'cancelled', 'canceled', 'rejected'])
const isTerminalTicket = ticket => TERMINAL_TICKET_STATUSES.has(String(ticket?.status ?? '').toLowerCase())

/**
 * Plan the idempotent routing migration: unfinished goal-linked tickets and pending notifications move to the
 * authoritative `goal.chatId`; terminal tickets, sent history and direct channel tickets stay untouched. Invalid or
 * unbound goals are skipped and returned in `skipped` for recording as rejections.
 * @param {{config?: any, goals?: any, tickets?: any, notify?: any}} [input]
 */
export function planNotifyRoutingMigration({ config, goals, tickets, notify } = {}) {
  const goalMap = new Map()
  for (const goal of Array.isArray(goals) ? goals : Object.values(isObject(goals) ? goals : {})) {
    if (goal?.id) goalMap.set(String(goal.id), goal)
  }
  const ticketList = Array.isArray(tickets) ? tickets : Object.values(isObject(tickets) ? tickets : {})
  const ticketChanges = []
  const skipped = []
  for (const ticket of ticketList) {
    if (!ticket?.id || !ticket.goalId) continue
    if (isTerminalTicket(ticket)) continue
    const goal = goalMap.get(String(ticket.goalId))
    const route = resolveNotifyRoute({ goal, goalId: ticket.goalId, ticket, config,
      repoId: ticket.repoId, channelId: ticket.origin?.channelId })
    const currentChannel = String(ticket.origin?.channelId ?? '')
    if (!route.ok) {
      skipped.push({ kind: 'ticket', id: ticket.id, goalId: ticket.goalId, code: route.code, reason: route.reason,
        repoId: ticket.repoId, targetChannelId: currentChannel, expectedChannelId: route.values?.expectedChannelId ?? goal?.chatId ?? '' })
      continue
    }
    if (currentChannel !== route.channelId) {
      ticketChanges.push({ id: ticket.id, goalId: ticket.goalId, from: currentChannel, to: route.channelId,
        channelType: Number(ticket.origin?.channelType) || route.channelType })
    }
  }
  const notifyChanges = []
  const items = Array.isArray(notify?.items) ? notify.items : []
  for (const item of items) {
    if (item?.status !== 'pending' || !item?.goalId) continue
    const goal = goalMap.get(String(item.goalId))
    const ticket = item.ticketId ? ticketList.find(entry => entry?.id === item.ticketId) : undefined
    const route = resolveNotifyRoute({ goal, goalId: item.goalId, ticket, config,
      repoId: item.repoId ?? ticket?.repoId, channelId: item.channelId, channelType: item.channelType })
    if (!route.ok) {
      skipped.push({ kind: 'notify', id: item.id ?? item.key, key: item.key, goalId: item.goalId,
        ticketId: item.ticketId, code: route.code, reason: route.reason, repoId: item.repoId ?? ticket?.repoId,
        targetChannelId: String(item.channelId ?? ''), expectedChannelId: route.values?.expectedChannelId ?? goal?.chatId ?? '' })
      continue
    }
    if (String(item.channelId ?? '') !== route.channelId || !item.channelType) {
      notifyChanges.push({ id: item.id, key: item.key, from: String(item.channelId ?? ''), to: route.channelId,
        channelType: Number(item.channelType) || route.channelType })
    }
  }
  return { ticketChanges, notifyChanges, skipped }
}

/**
 * Copy-on-write application of a migration plan. Returns fresh ticket/notify objects without mutating the inputs.
 * @param {{tickets?: any, notify?: any, plan?: any}} [input]
 */
export function applyNotifyRoutingMigration({ tickets, notify, plan } = {}) {
  const ticketList = Array.isArray(tickets) ? tickets : Object.values(isObject(tickets) ? tickets : {})
  const ticketById = new Map(plan?.ticketChanges?.map(change => [String(change.id), change]) ?? [])
  const changedTickets = []
  const nextTickets = ticketList.map(ticket => {
    const change = ticketById.get(String(ticket?.id))
    if (!change) return ticket
    const next = { ...ticket, origin: { ...(ticket.origin ?? {}), channelId: change.to } }
    changedTickets.push(next)
    return next
  })
  const notifyChangeByKey = new Map()
  for (const change of plan?.notifyChanges ?? []) {
    if (change.id && notifyChangeByKey.get(String(change.id)) === undefined) notifyChangeByKey.set(String(change.id), change)
    if (change.key) notifyChangeByKey.set(`key:${change.key}`, change)
  }
  const nextItems = (Array.isArray(notify?.items) ? notify.items : []).map(item => {
    const change = (item?.id && notifyChangeByKey.get(String(item.id))) || (item?.key && notifyChangeByKey.get(`key:${item.key}`))
    if (!change) return item
    return { ...item, channelId: change.to, channelType: Number(item.channelType) || change.channelType }
  })
  const nextNotify = { ...(isObject(notify) ? notify : {}), items: nextItems }
  return { tickets: nextTickets, ticketListChanged: changedTickets, notify: nextNotify }
}

const COMMAND_WORDS = {
  知道了: 'ack', 回答: 'answer', 重试: 'retry', 停止: 'stop', 发布: 'publish', 验收: 'accept', 拒绝: 'reject', 重发: 'resend',
}
const COMMAND_RE = new RegExp(`^(知道了|回答|重试|停止|发布|验收|拒绝|重发)\\s+(?:T-)?([${CODE_ALPHABET}]{${TICKET_CODE_LENGTH}})(?:[\\s:：]+([\\s\\S]+))?$`, 'i')

/**
 * Parse one group message as a notification command. Only the exact shape is accepted, so ordinary chat that happens
 * to mention a ticket code is not swallowed. `回答` and `拒绝` require the trailing text; the rest ignore it.
 * @returns {{ kind: string, code: string, text: string } | undefined}
 */
export function parseNotifyCommand(input) {
  const match = COMMAND_RE.exec(String(input ?? '').trim())
  if (!match) return undefined
  const kind = COMMAND_WORDS[match[1]]
  if (!kind) return undefined
  const code = match[2].toUpperCase()
  const text = String(match[3] ?? '').trim()
  if ((kind === 'answer' || kind === 'reject') && !text) return undefined
  return { kind, code, text: text.slice(0, 4000) }
}

/** Is this message shaped like a notification command at all (used before the review parser)? */
export const isNotifyCommand = input => Boolean(parseNotifyCommand(input))

/** Quiet hours `{from,to}` as `HH:MM`; empty or malformed means "no quiet hours". Overnight (`22:00`–`08:00`) works. */
export function inQuietHours(silence, date = new Date()) {
  const from = parseClock(silence?.from)
  const to = parseClock(silence?.to)
  if (from === undefined || to === undefined || from === to) return false
  const minutes = date.getHours() * 60 + date.getMinutes()
  if (from < to) return minutes >= from && minutes < to
  return minutes >= from || minutes < to
}

function parseClock(value) {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(value ?? '').trim())
  return match ? Number(match[1]) * 60 + Number(match[2]) : undefined
}
