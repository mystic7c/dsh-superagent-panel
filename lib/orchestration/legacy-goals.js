/**
 * Kernel compatibility tick for non-workflow legacy goals. It mirrors the round/limit/phase/ticket-evidence part of
 * the old GoalStore tick over the runtime working copy only: no repository spec probe or git access happens here.
 * ACs come from `goal.specs.acIds`; a ticket marks them passed only through explicit `ticket.acIds` (never free text).
 */
import { createHash } from 'node:crypto'
import { findingCategoryOfRun } from '../live/findings.js'

const ACTIVITY_MAX = 200
const ROUND_SETTLED = new Set(['accepted', 'ready', 'merged', 'deployed', 'failed', 'ci-failed', 'deploy-failed',
  'closed', 'dismissed', 'stopped'])
const ACCEPTANCE_INTENTS = new Set(['unmet', 'new-idea', 'no-evidence'])

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

function fingerprintOf(text) {
  return createHash('sha256').update(String(text ?? '').replace(/\s+/g, ' ').trim().toLowerCase()).digest('hex').slice(0, 12)
}

function ticketStageOf(status) {
  return ['deployed', 'merged', 'closed', 'dismissed'].includes(status) ? 'done'
    : ['failed', 'ci-failed', 'deploy-failed'].includes(status) ? 'failed'
      : status === 'gate-blocked' || status === 'awaiting-answer' ? 'parked' : 'open'
}

/** Token usage over this goal's linked tickets, same arithmetic the old goal budget check uses. */
function usedTokensOf(goal, linked, runs) {
  const ids = new Set(linked.map(ticket => String(ticket?.id ?? '')))
  let usedTokens = 0
  for (const run of Array.isArray(runs) ? runs : []) {
    if (!isObject(run) || !ids.has(String(run.ticketId ?? ''))) continue
    const input = Number(run.usage?.input_tokens ?? run.usage?.inputTokens ?? 0)
    const output = Number(run.usage?.output_tokens ?? run.usage?.outputTokens ?? 0)
    const total = Number(run.usage?.total_tokens ?? run.usage?.totalTokens ?? 0)
    const value = Number.isFinite(total) && total > 0 ? total
      : (Number.isFinite(input) ? input : 0) + (Number.isFinite(output) ? output : 0)
    if (value > 0) usedTokens += value
  }
  return usedTokens
}

function budgetLimitHit(goal, linked, runs) {
  const budget = Number(goal?.policy?.budgetTokens ?? 0)
  if (!Number.isFinite(budget) || budget <= 0) return false
  return usedTokensOf(goal, linked, runs) >= budget
}

function evidenceOf(ticket) {
  const deployment = isObject(ticket?.links?.deployment) ? ticket.links.deployment : {}
  return {
    accepted: ticket?.links?.acceptance?.ok === true,
    state: String(ticket?.status ?? ''),
    deployStatus: typeof deployment.status === 'string' ? deployment.status : '',
    matchesHead: deployment.matchesHead === true,
  }
}

function terminalOf(evidence, repo) {
  if (evidence.accepted) return true
  const acceptance = repo?.acceptance ?? 'deployed'
  if (acceptance === 'merged') return evidence.state === 'merged' || evidence.state === 'deployed'
  return evidence.state === 'deployed' || (evidence.deployStatus === 'success' && evidence.matchesHead === true)
}

function explicitAcIds(ticket, acs) {
  const named = Array.isArray(ticket?.acIds) ? ticket.acIds.filter(value => typeof value === 'string') : []
  return [...new Set(named)].filter(id => acs.includes(id))
}

/** AC ids frozen on the goal record (the compatibility layer does not re-probe repository specs). */
export function legacyGoalAcIds(goal) {
  return Array.isArray(goal?.specs?.acIds) ? goal.specs.acIds.filter(id => typeof id === 'string' && id) : []
}

/** Re-derive the all-ACs condition from `acResults` right after a human verdict (old GoalStore.recomputeConditions). */
export function recomputeLegacyGoalConditions(goal) {
  if (!isObject(goal)) return false
  const entry = (Array.isArray(goal.doneWhen) ? goal.doneWhen : []).find(item => item?.id === 'all_acs_verified')
  if (!entry) return false
  const acs = legacyGoalAcIds(goal)
  const results = isObject(goal.acResults) ? goal.acResults : {}
  const passed = acs.filter(id => results[id] === 'passed').length
  const state = acs.length > 0 && acs.every(id => results[id] === 'passed') ? 'met'
    : acs.some(id => results[id] === 'failed') ? 'unmet' : 'waiting'
  const detail = `${passed}/${acs.length} 条通过`
  let changed = false
  if (entry.state !== state) { entry.state = state; changed = true }
  if (entry.detail !== detail) { entry.detail = detail; changed = true }
  return changed
}

function clearBlockNotice(goal) {
  delete goal.blockNotifiedAt
  delete goal.blockNotifiedReason
  delete goal.blockNotifyAttemptAt
}

/**
 * Advance one non-workflow goal deterministically. Mutates `goal` in place and reports whether anything changed.
 * @param {{ goal?: any, tickets?: any[], runs?: any[], repos?: any[], at?: string }} [input]
 */
export function legacyGoalTick(input = {}) {
  const { goal, tickets = [], runs = [], repos = [], at = new Date().toISOString() } = input
  if (!isObject(goal) || typeof goal.id !== 'string') return { changed: false, skipped: 'invalid' }
  if (goal.workflowRef || goal.stopped === true
    || ['done', 'queued', 'stopped'].includes(String(goal.state ?? ''))) {
    return { changed: false, skipped: 'inactive' }
  }
  const linked = (Array.isArray(tickets) ? tickets : []).filter(ticket => isObject(ticket) && ticket.goalId === goal.id)
  const repo = (Array.isArray(repos) ? repos : []).find(item => isObject(item) && item.id === goal.repo)
  const acceptanceMode = repo?.acceptance ?? 'deployed'
  let changed = false
  const push = (kind, text, ref, textI18n) => {
    goal.activity = [...(Array.isArray(goal.activity) ? goal.activity : []),
      { at, kind, text, ...(ref ? { ref } : {}), ...(textI18n ? { textI18n } : {}) }].slice(-ACTIVITY_MAX)
    changed = true
  }
  const seenRefs = new Set((Array.isArray(goal.activity) ? goal.activity : []).map(entry => entry?.ref).filter(Boolean))
  const bootstrapping = goal.mode === 'delivery' && goal.phase === 'bootstrap'
  const maxSeen = linked.reduce((max, ticket) => (ROUND_SETTLED.has(ticket?.status)
    ? Math.max(max, Number(ticket?.round) || 0) : max), 0)
  const batch = linked.filter(ticket => Number(ticket?.round) === Number(goal.round))
  const batchDone = batch.length > 0 && batch.every(ticket => ROUND_SETTLED.has(ticket?.status))
  const nextRound = bootstrapping ? Math.max(0, maxSeen)
    : batchDone ? Math.max(maxSeen, Number(goal.round) || 0) + 1
      : Math.max(1, Number(goal.round) || 0)
  const maxRounds = Number(goal.maxRounds)
  const maxTickets = Number(goal.maxTickets)
  const roundLimitHit = !bootstrapping && Number.isFinite(maxRounds) && maxSeen + 1 > maxRounds
  const ticketLimitHit = !bootstrapping && Number.isFinite(maxTickets)
    && linked.filter(ticket => ticket?.id && Number(ticket?.round) === Number(goal.round)).length >= maxTickets
  const budgetHit = !bootstrapping && budgetLimitHit(goal, linked, runs)
  const blockedFor = roundLimitHit ? 'rounds' : ticketLimitHit ? 'tickets' : budgetHit ? 'budget' : ''
  if (!blockedFor && goal.state === 'blocked' && goal.blockReason) {
    goal.state = 'active'
    goal.blockReason = ''
    clearBlockNotice(goal)
    push('unblock', '上限已放宽：目标恢复进行。', undefined, { code: 'goals.activity.unblocked' })
  }
  if (roundLimitHit) {
    if (goal.state !== 'blocked' || goal.blockReason !== 'rounds') {
      goal.state = 'blocked'
      goal.blockReason = 'rounds'
      push('round-limit', `达到轮次硬上限（${goal.maxRounds} 轮）`, undefined,
        { code: 'goals.activity.round-limit', values: { max: goal.maxRounds } })
    }
  } else if (ticketLimitHit) {
    if (goal.state !== 'blocked' || goal.blockReason !== 'tickets') {
      goal.state = 'blocked'
      goal.blockReason = 'tickets'
      push('ticket-limit', `达到工单硬上限（${goal.maxTickets} 张）`, undefined,
        { code: 'goals.activity.ticket-limit', values: { max: goal.maxTickets } })
    }
  } else if (budgetHit) {
    if (goal.state !== 'blocked' || goal.blockReason !== 'budget') {
      goal.state = 'blocked'
      goal.blockReason = 'budget'
      push('budget-limit', `达到 token 预算上限（${goal.policy?.budgetTokens}）`, undefined,
        { code: 'goals.activity.budget-limit', values: { max: goal.policy?.budgetTokens } })
    }
  } else if (nextRound > Number(goal.round ?? 0)) {
    goal.round = nextRound
    changed = true
  }

  const acs = legacyGoalAcIds(goal)
  for (const ticket of linked) {
    if (!ticket?.id) continue
    if (!seenRefs.has(ticket.id)) {
      seenRefs.add(ticket.id)
      push('ticket', `工单 ${ticket.id} 已关联`, ticket.id, { code: 'goals.activity.ticket', values: { ticket: ticket.id } })
    }
    if (ticket.links?.acceptance?.ok === true) {
      for (const acId of explicitAcIds(ticket, acs)) {
        if (goal.acResults?.[acId] !== 'passed') {
          goal.acResults = { ...(goal.acResults ?? {}), [acId]: 'passed' }
          changed = true
        }
        const previous = goal.acSources?.[acId]
        if (!previous || previous.ticket !== ticket.id || previous.kind !== 'ticket') {
          goal.acSources = { ...(goal.acSources ?? {}), [acId]: { kind: 'ticket', ticket: ticket.id, at: ticket.updatedAt ?? null } }
          changed = true
        }
      }
    } else if (ticketStageOf(ticket.status) === 'failed') {
      const latestRun = (Array.isArray(runs) ? runs : []).filter(run => run?.ticketId === ticket.id)
        .sort((left, right) => String(left.startedAt ?? '').localeCompare(String(right.startedAt ?? ''))).at(-1)
      const category = findingCategoryOfRun(latestRun, ticket)
      if (category === 'code-defect') {
        for (const acId of explicitAcIds(ticket, acs)) {
          if (goal.acResults?.[acId] === 'passed') {
            goal.acResults = { ...(goal.acResults ?? {}), [acId]: 'failed' }
            goal.acSources = { ...(goal.acSources ?? {}), [acId]: { kind: 'ticket', ticket: ticket.id, at: ticket.updatedAt ?? null } }
            changed = true
          }
        }
        if (goal.phase !== 'fixing') { goal.phase = 'fixing'; changed = true }
      }
      const fingerprint = fingerprintOf(`${ticket.title ?? ''}\n${ticket.body ?? ''}`)
      const existing = (Array.isArray(goal.issues) ? goal.issues : []).find(issue => issue?.fingerprint === fingerprint)
      if (existing) {
        const occurrences = Number(existing.occurrences ?? 1) + (existing.ticket === ticket.id ? 0 : 1)
        if (existing.state !== ticket.status || existing.category !== category || existing.occurrences !== occurrences) {
          existing.state = ticket.status
          existing.category = category
          existing.occurrences = occurrences
          changed = true
        }
      } else {
        goal.issues = [...(Array.isArray(goal.issues) ? goal.issues : []), { fingerprint,
          acIds: explicitAcIds(ticket, acs), ticket: ticket.id, state: ticket.status, category, occurrences: 1 }]
        changed = true
      }
    }
  }

  const setCondition = (id, state) => {
    const entry = (Array.isArray(goal.doneWhen) ? goal.doneWhen : []).find(item => item?.id === id)
    if (entry && entry.state !== state) { entry.state = state; changed = true }
  }
  const canSettle = !bootstrapping
  const terminal = canSettle ? linked.find(ticket => terminalOf(evidenceOf(ticket), repo)) : undefined
  if (terminal) {
    setCondition('uat_deployed_ok', 'met')
    const evidence = evidenceOf(terminal)
    const ref = `deploy:${terminal.id}`
    if (!seenRefs.has(ref)) {
      seenRefs.add(ref)
      push('deploy', `验收通过（${evidence.accepted ? '人工验收' : evidence.state}）`, terminal.id,
        evidence.accepted ? { code: 'goals.activity.deploy-accepted' }
          : { code: 'goals.activity.deploy', values: { state: evidence.state } })
    }
  }
  const deployPending = acceptanceMode === 'merged' ? [] : ['merged']
  const awaitingDeploy = linked.some(ticket => [...deployPending, 'ready', 'pushed', 'ci-pending']
    .includes(String(ticket?.status ?? '')))
  if (goal.mode === 'loop' && goal.phase !== 'verdict' && goal.phase !== 'fixing') {
    const nextPhase = awaitingDeploy ? 'waiting-deploy' : 'testing'
    if (goal.phase !== nextPhase) { goal.phase = nextPhase; changed = true }
  }
  const allPassed = acs.length > 0 && acs.every(id => goal.acResults?.[id] === 'passed')
  if (acs.length && goal.mode !== 'delivery') {
    const anyFailed = acs.some(id => goal.acResults?.[id] === 'failed')
    setCondition('all_acs_verified', allPassed ? 'met' : anyFailed ? 'unmet' : 'waiting')
  }
  if (terminal && goal.phase !== 'verdict') {
    const nextPhase = goal.mode === 'delivery' || allPassed ? 'verdict' : 'verifying'
    if (goal.phase !== nextPhase) { goal.phase = nextPhase; changed = true }
  }
  const doneWhen = Array.isArray(goal.doneWhen) ? goal.doneWhen : []
  const metAll = canSettle && doneWhen.length > 0 && doneWhen.every(entry =>
    entry?.id === 'all_acs_verified' ? (goal.mode === 'delivery' || entry.state === 'met') : entry?.state === 'met')
  if (metAll && goal.state !== 'done') {
    goal.state = 'done'
    goal.phase = 'verdict'
    changed = true
    const deliveryVerdict = goal.mode === 'delivery' || acs.length === 0
    push('verdict',
      deliveryVerdict ? '目标完成：交付已验收（交付型：按合并+部署判定）' : '目标完成：验收通过且范围内 AC 都有通过证据',
      undefined, deliveryVerdict
        ? { code: 'goals.activity.verdict-delivery' }
        : { code: 'goals.activity.verdict' })
  }
  if (changed) goal.updatedAt = at
  return {
    changed,
    status: { state: String(goal.state ?? ''), phase: goal.phase ?? null, round: Number(goal.round ?? 0),
      blockReason: typeof goal.blockReason === 'string' && goal.blockReason ? goal.blockReason : null },
  }
}

/** Promote queued goals in creation order once their repository has no active loop goal left (old tick rule). */
export function promoteQueuedLegacyGoals(input = {}) {
  const { goals = [], at = new Date().toISOString() } = input
  let changed = false
  const promoted = []
  for (const goal of goals) {
    if (!isObject(goal) || goal.state !== 'queued' || goal.stopped === true) continue
    const blocking = goals.find(other => other !== goal && other?.repo === goal.repo
      && other?.state === 'active' && other?.mode === 'loop' && !other?.stopped)
    if (blocking) continue
    goal.state = 'active'
    goal.phase = Number(goal.specs?.acCount) > 0 ? 'testing' : 'bootstrap'
    if (goal.phase !== 'bootstrap' && goal.mode === 'loop' && !(Number(goal.round) > 0)) goal.round = 1
    goal.updatedAt = at
    clearBlockNotice(goal)
    goal.activity = [...(Array.isArray(goal.activity) ? goal.activity : []),
      { at, kind: 'open', text: '排在前面的目标已结束，本目标开始',
        textI18n: { code: 'goals.activity.promoted' } }].slice(-ACTIVITY_MAX)
    promoted.push(goal.id)
    changed = true
  }
  return { changed, promoted }
}

export { ACCEPTANCE_INTENTS }
