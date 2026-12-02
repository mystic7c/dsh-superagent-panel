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
  'merged', 'closed', 'started', 'system']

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

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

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

  const push = (event) => {
    if (!event?.key || seen.has(event.key)) return
    seen.add(event.key)
    events.push({ createdAt: now, expectsReply: REPLY_NOTIFY_TYPES.has(event.type), ...event })
  }
  const channelOf = ticket => {
    const channelId = ticket?.origin?.channelId
    return typeof channelId === 'string' && channelId
      ? { channelId, channelType: Number(ticket.origin.channelType) || Number(config.octo?.channelType) || 2 }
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
    if (!ticket) continue
    const channel = channelOf(ticket)
    if (!channel) continue
    push({
      key: `intake:${decision.id}`,
      type: 'intake',
      ticketId: ticket.id,
      ticketCode: ticketCode(ticket.id),
      priority: PRIORITY_OF_TYPE.intake,
      ...channel,
      data: { title: String(ticket.title ?? ticket.id), repoName: repoNameOf(config, ticket) },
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
    if (!ticket) continue
    const channel = channelOf(ticket)
    if (!channel) continue
    if (!freshSince(ticket, since)) continue
    const run = runOf(ticket)
    const mr = ticket.links?.mergeRequest ?? {}
    const uat = ticket.links?.deployment?.uat
    push({
      key: `inbox:${item.dedupeKey}`,
      type,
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
    if (enabled('question') && ticket.status === 'awaiting-answer') {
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

/**
 * Render one event as the fixed Chinese message the group sees. Deliberately short: what happened, which Ticket,
 * what a person can type next. Links are included when they exist; diff/logs/tokens/absolute paths never are.
 */
export function renderNotification(event) {
  const code = event?.ticketCode ? `T-${event.ticketCode}` : ''
  const data = isObject(event?.data) ? event.data : {}
  const ticketLine = code ? `工单：${code} · ${clip(data.title, 60)}` : ''
  const repoLine = data.repoName ? `仓库：${clip(data.repoName, 40)}` : ''
  const lines = []
  const add = (...values) => { for (const value of values) if (value) lines.push(value) }
  switch (event?.type) {
    case 'intake':
      add('Superagent: 已接单', ticketLine, repoLine,
        '接下来：自动执行，关键节点会在这里同步。',
        code ? `回复「知道了 ${code}」可静音本单的后续提示。` : '')
      break
    case 'failure':
      add('Superagent: 执行失败', ticketLine,
        data.error ? `原因：${clip(data.error, 200)}` : `原因：${clip(data.summary, 200)}`,
        code ? `回复「重试 ${code}」重新执行，或到面板查看详情。` : '')
      break
    case 'gate':
      add('Superagent: 闸门未通过', ticketLine,
        data.gate ? `闸门：${clip(data.gate, 60)}` : '',
        data.gateOutput ? `输出：${clip(data.gateOutput.split(/\r?\n/).filter(Boolean).at(-1), 160)}` : '',
        code ? `回复「重试 ${code}」重跑闸门，或到面板选择放行/停止。` : '')
      break
    case 'question':
      add('Superagent: 需要你回答', ticketLine,
        data.question ? `问题：${clip(data.question, 400)}` : '',
        code ? `回复「回答 ${code} <你的回答>」。` : '')
      break
    case 'accept':
      add('Superagent: 等待验收', ticketLine, repoLine,
        data.mrUrl ? `MR：${clip(data.mrUrl, 300)}` : '',
        data.uatUrl ? `UAT：${clip(data.uatUrl, 300)}` : '',
        code ? `回复「验收 ${code}」或「拒绝 ${code} <原因>」。` : '')
      break
    case 'merge':
      add('Superagent: 合并被阻塞', ticketLine,
        data.reason ? `原因：${clip(data.reason, 160)}` : '',
        '到 GitLab 处理后再核对合并，或回复「知道了」。')
      break
    case 'publish':
      add('Superagent: 改动已完成，等待发布', ticketLine, repoLine,
        code ? `回复「发布 ${code}」创建 MR。` : '')
      break
    case 'delivered':
      add('Superagent: MR 已创建', ticketLine, data.mrUrl ? `MR：${clip(data.mrUrl, 300)}` : '',
        'CI 与合并结果会继续同步。')
      break
    case 'merged':
      add('Superagent: 已合并', ticketLine, data.mrUrl ? `MR：${clip(data.mrUrl, 300)}` : '',
        data.commit ? `合并提交：${clip(data.commit, 12)}` : '', '部署与验收结果会继续同步。')
      break
    case 'closed':
      add('Superagent: 工单已关闭', ticketLine, data.error ? `原因：${clip(data.error, 200)}` : '')
      break
    case 'started':
      add('Superagent: 开始执行', ticketLine, repoLine)
      break
    case 'digest': {
      const counts = isObject(data.counts) ? data.counts : {}
      add(`Superagent: 昨日概况 ${data.date ?? ''}`,
        `新接单 ${counts.intake ?? 0} · 已合并 ${counts.merged ?? 0} · 失败 ${counts.failed ?? 0} · 关闭 ${counts.closed ?? 0} · 等你 ${counts.waiting ?? 0}`)
      for (const item of Array.isArray(data.failures) ? data.failures : []) {
        add(`失败：${clip(item.title, 40)}（T-${item.ticketCode}）`)
      }
      for (const item of Array.isArray(data.waitingList) ? data.waitingList : []) {
        add(`等你：${clip(item.title, 40)}（T-${item.ticketCode}）`)
      }
      add('详情到面板查看。')
      break
    }
    case 'system':
      add('Superagent: 来源异常', data.title ? `来源：${clip(data.title, 60)}` : '',
        data.summary ? `详情：${clip(data.summary, 200)}` : '')
      break
    default:
      add('Superagent: 工单进展', ticketLine)
  }
  return clip(lines.filter(Boolean).join('\n'), 1500)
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
