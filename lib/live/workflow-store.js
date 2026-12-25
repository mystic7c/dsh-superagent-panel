/**
 * Workflow ledger (design N02): one directory per goal — `<stateDir>/workflow/<goalId>/`.
 *
 * `state.json` is the mutable index (revision, status, contract, nodes, budget, record refs) written atomically;
 * `records/<id>.json` are append-only evidence files. Records exist so a conclusion stays readable after the run window
 * and worktree are gone (AC-030): the index is a cache, `listRecords` reads the directory and reports what it could not
 * parse instead of silently hiding a missing conclusion.
 *
 * Ownership is process-level (design §6.6): `claim` refuses a different live pid, and a dead pid is reclaimable, which
 * covers "the previous engine crashed". It is not cross-machine fencing, and `leaseAt` is not a hard fence.
 */
import { createHash, randomBytes } from 'node:crypto'
import { mkdir, readdir, readFile, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { copyFileDurable, renameDurable, writeFileDurable } from './durable.js'
import { serial } from '../util.js'
import { captureRollback } from './rollback.js'
import { loadLedger } from './change-ledger.js'
import { ownedResources } from './resource-lease.js'

export const WORKFLOW_SCHEMA_VERSION = 1

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

/** An evidence request is a request for more evidence, never a verdict; validate its own shape only. */
function validEvidenceRequest(record) {
  if (!isObject(record)) return false
  if (typeof record.acId !== 'string' || record.acId.trim() === '') return false
  if (typeof record.note !== 'string' || record.note.trim() === '' || record.note.length > 1000) return false
  if (typeof record.requestId !== 'string' || record.requestId.trim() === '' || record.requestId.length > 160) return false
  if (!Number.isInteger(record.contractRevision)) return false
  if (typeof record.specDigest !== 'string' || typeof record.target !== 'string') return false
  if (!isObject(record.actor) || typeof record.actor.kind !== 'string' || record.actor.kind.trim() === ''
    || typeof record.actor.id !== 'string' || record.actor.id.trim() === '') return false
  return true
}

/** A waiver actor is a non-blank string or a plain object carrying at least one non-blank string value. */
const validWaiverActor = actor => typeof actor === 'string'
  ? actor.trim() !== ''
  : isObject(actor) && Object.values(actor).some(value => typeof value === 'string' && value.trim() !== '')

/** A run reconciliation mark is written only on a settled worker reservation; the snapshot stays audit evidence. */
const validRunReconciliation = (reconciliation, reservation) => isObject(reconciliation)
  && typeof reconciliation.decisionRef === 'string' && reconciliation.decisionRef.trim() !== ''
  && (reconciliation.outcome === 'consumed' || reconciliation.outcome === 'released')
  && typeof reconciliation.reason === 'string' && reconciliation.reason.trim() !== ''
  && typeof reconciliation.at === 'string' && reconciliation.at.trim() !== ''
  && validWaiverActor(reconciliation.actor)
  && (reconciliation.snapshot === undefined || isObject(reconciliation.snapshot))
  && reservation.kind !== 'program'
  && (reservation.state === 'consumed' || reservation.state === 'released')

const textField = value => (typeof value === 'string' ? value.trim() : '')

/** Reported usage only: a missing figure stays unknown instead of being charged as zero. */
export function runUsageTokensOf(run) {
  if (!isObject(run)) return undefined
  const usage = isObject(run.worker?.usage) ? run.worker.usage : (isObject(run.usage) ? run.usage : undefined)
  if (!usage) return undefined
  const valid = value => Number.isFinite(value) && value >= 0
  const total = usage.total_tokens ?? usage.totalTokens
  if (valid(total)) return total
  const input = usage.input_tokens ?? usage.inputTokens
  const output = usage.output_tokens ?? usage.outputTokens
  if (!valid(input) && !valid(output)) return undefined
  return (valid(input) ? input : 0) + (valid(output) ? output : 0)
}

/**
 * Shared ownership check for budget settlement: a ticket/run must belong to the goal, node and ticket attempting to
 * settle. A run always carries the ticket it ran for; optional goal/node fields on the run must agree when present.
 * @param {{ goalId?: string, nodeId?: string, ticketId?: string, ticket?: any, run?: any }} [input]
 */
export function runOwnershipProblem({ goalId = '', nodeId = '', ticketId = '', ticket, run } = /** @type {any} */ ({})) {
  if (!isObject(ticket)) return { field: 'ticket', reason: '缺少工单' }
  const boundTicketId = textField(ticketId)
  if (boundTicketId && String(ticket.id ?? '') !== boundTicketId) {
    return { field: 'ticket', reason: `工单 ${String(ticket.id ?? '—')} 与预期的 ${boundTicketId} 不一致` }
  }
  const goal = textField(goalId)
  const node = textField(nodeId)
  const ticketGoal = textField(ticket.goalId) || textField(ticket.workflow?.goalId)
  if (goal && ticketGoal && ticketGoal !== goal) {
    return { field: 'goal', reason: `工单属于目标 ${ticketGoal}，不是 ${goal}` }
  }
  const ticketNode = textField(ticket.workflow?.nodeId)
  if (node && ticketNode && ticketNode !== node) {
    return { field: 'node', reason: `工单节点 ${ticketNode} 与当前节点 ${node} 不一致` }
  }
  if (isObject(run)) {
    const runTicket = textField(run.ticketId)
    if (!boundTicketId || runTicket !== boundTicketId) {
      return { field: 'ticket',
        reason: `运行 ${String(run.id ?? '—')} 属于工单 ${runTicket || '（无）'}，不是 ${boundTicketId || '（无）'}` }
    }
    const runGoal = textField(run.goalId) || textField(run.workflow?.goalId)
    if (goal && runGoal && runGoal !== goal) {
      return { field: 'goal', reason: `运行 ${String(run.id ?? '—')} 属于目标 ${runGoal}，不是 ${goal}` }
    }
    const runNode = textField(run.nodeId) || textField(run.workflow?.nodeId)
    if (node && runNode && runNode !== node) {
      return { field: 'node', reason: `运行 ${String(run.id ?? '—')} 属于节点 ${runNode}，不是 ${node}` }
    }
  }
  return null
}

/** A queued ticket stopped/dismissed before any run is positive evidence that its reserved attempt never started. */
export function ticketConfirmedNotStarted({ ticket, run } = /** @type {any} */ ({})) {
  if (!isObject(ticket)) return false
  if (textField(ticket.runId)) return false
  const queuedStop = isObject(ticket.stop) && ticket.stop.mode === 'queued'
  const queuedDismissal = ticket.links?.dismissal?.fromStatus === 'queued'
  // 旧链路可能先给排队工单留下 dryRun 占位 run；操作者停止从未真正派发的排队工单时，占位 run 不应算作已消耗尝试。
  // 但只要有 Worker Session、执行证据或未确认退出，就不能把“留在队列里的占位 Run”当作从未启动。
  if (isObject(run)) {
    if (!(run.dryRun === true && queuedStop && !textField(ticket.runId))) return false
    if (runHasExecutionEvidence(run) || runNeedsExitVerification(run, ticket)) return false
    return !ticketHasExecutionEvidence(ticket)
  }
  if (queuedStop) return !ticketHasExecutionEvidence(ticket)
  return queuedDismissal && !ticketHasExecutionEvidence(ticket)
}

// An earlier unknown exit is sticky. A later snapshot omitting exitConfirmed is not confirmation.
export function awaitingExit(state, ticket, run) {
  const held = state?.budget?.reservations?.find(entry => entry.kind !== 'program'
    && entry.state === 'unknown' && entry.ticketId && entry.ticketId === ticket?.id)
  return Boolean(held && (!run?.id || (held.runId && held.runId !== run.id)
    || (run.exitConfirmed !== true && run.worker?.exitConfirmed !== true) || runExitUnconfirmed(run)))
}

export function tokenOnlyWait(state) {
  const reason = state?.blockedReasonI18n ?? state?.reasonI18n
  return state?.status === 'waiting' && reason?.code === 'workflow.budget-exhausted'
    && reason.values?.limit === 'tokens' && !state.budget?.accountingHolds?.length
    && !state.budget?.reservations?.some(entry => entry.state === 'unknown')
}

/** Whether a Run's exit is explicitly unconfirmed and must not be treated as completed work. */
export function runExitUnconfirmed(run) {
  if (!isObject(run)) return false
  if (run.exitConfirmed === false || run.worker?.exitConfirmed === false) return true
  return ['interrupted', 'unknown', 'lost'].includes(textField(run.status))
}

/** Any durable sign that a worker/session actually left execution evidence for this Run or Ticket. */
export function runHasExecutionEvidence(run) {
  if (!isObject(run)) return false
  const worker = run.worker
  if (isObject(worker) && Object.keys(worker).some(key => {
    if (key === 'exitConfirmed') return worker.exitConfirmed !== true
    const value = worker[key]
    if (typeof value === 'string') return value.trim() !== ''
    if (Array.isArray(value)) return value.length > 0
    return isObject(value) && Object.keys(value).length > 0
  })) return true
  if (textField(run.sessionId) || textField(run.workerSessionId)
    || (typeof run.pid === 'number' && Number.isFinite(run.pid) && run.pid > 0)) return true
  if (Array.isArray(run.toolCalls) && run.toolCalls.length) return true
  if (Array.isArray(run.steps) && run.steps.some(step => String(step?.name ?? '').includes('worker'))) return true
  for (const key of ['session', 'trace', 'workerSession', 'report', 'output']) {
    const value = run[key]
    if (typeof value === 'string' ? value.trim() !== '' : (Array.isArray(value) ? value.length > 0 : isObject(value) && Object.keys(value).length > 0)) return true
  }
  return false
}

function ticketHasExecutionEvidence(ticket) {
  if (!isObject(ticket)) return false
  if (textField(ticket.runId) || textField(ticket.sessionId) || textField(ticket.workerSessionId)) return true
  if (Array.isArray(ticket.assignments) && ticket.assignments.some(assignment =>
    ['running', 'working'].includes(String(assignment?.state ?? '')) || textField(assignment?.sessionId))) return true
  if (isObject(ticket.session) || isObject(ticket.workerSession)) return true
  if (Array.isArray(ticket.evidence) && ticket.evidence.length) return true
  return isObject(ticket.links?.evidence) && Object.keys(ticket.links.evidence).length > 0
}

/**
 * Whether a previous Run still needs explicit exit confirmation before any retry/new Run may take over.
 * A terminal status is legacy-compatible confirmation unless the Ticket/Run still carries queued-stop placeholder
 * context or the exit was explicitly reported unconfirmed. Worker sessions/evidence are never dismissed by dryRun
 * alone.
 */
export function runNeedsExitVerification(run, ticket) {
  if (!isObject(run)) return false
  if (run.status === 'interrupted' && run.interruption?.canResume === true) return false
  if (run.exitConfirmed === false || run.worker?.exitConfirmed === false
    || ['unknown', 'lost'].includes(textField(run.status))
    || (run.status === 'interrupted' && run.interruption?.canResume === false)) return true
  if (run.exitConfirmed === true || run.worker?.exitConfirmed === true) return false
  const placeholder = isObject(ticket) && (
    (isObject(ticket.stop) && ticket.stop.mode === 'queued')
    || ticket.links?.dismissal?.fromStatus === 'queued'
  )
  if (placeholder) {
    return runHasExecutionEvidence(run)
  }
  // Without queued/dryRun placeholder context only an explicitly still-active Run that already left execution
  // evidence blocks a takeover; ordinary legacy terminal/settled Run records stay compatible.
  return ['running', 'working', 'dispatching', 'preparing', 'answered'].includes(textField(run.status))
    && runHasExecutionEvidence(run)
}

/** Frozen implementation identity; a previous attempt may have cleared the node's current ticket pointer. */
export function roundCandidateOf(state, tickets = []) {
  const implement = (state?.nodes ?? []).find(node => node.taskRole === 'implement')
  const candidate = implement?.outputs?.candidate
  if (candidate?.commit) return candidate
  return tickets.filter(ticket => (ticket?.workflow?.goalId ?? ticket?.goalId) === state?.goalId
    && ticket?.workflow?.nodeId === implement?.id && ticket?.workflowHold?.candidate?.commit)
    .sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')))[0]?.workflowHold?.candidate ?? null
}

const roundAmount = value => typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null
const roundDigest = value => createHash('sha256').update(canonicalJson(value)).digest('hex')

/** Authorization (A), repository ceiling (R), effective ceiling (E) and used high-water mark are distinct facts. */
export function roundLimitsOf({ goal, state, workflow, tickets = [] } = /** @type {any} */ ({})) {
  const authorized = roundAmount(goal?.maxRounds)
  const policy = roundAmount(goal?.policy?.maxRounds)
  const repoLimit = roundAmount(workflow?.plan?.maxRounds)
  const stored = roundAmount(state?.budget?.limits?.iterations)
  const effective = Math.min(20, ...[authorized, policy, repoLimit, stored].filter(value => value !== null))
  const revision = Number(state?.budget?.roundRevision ?? 0)
  const pending = Boolean(state?.roundRecoveryPending || state?.budget?.roundAdjustmentPending)
    || (goal?.roundBudgetRevision !== undefined && Number(goal.roundBudgetRevision) !== revision)
  const authorization = state?.budget?.roundAuthorization
  const result = { authorized, repoLimit, effective, used: Number(state?.budget?.iterations ?? 0), revision,
    authorization: authorization?.maxRounds === authorized
      ? authorization.source === 'goal-open' ? 'initial' : authorization.recordId ? 'audited' : 'unverified'
      : 'unverified', pending }
  return { ...result, snapshot: roundDigest({ goalId: goal?.id ?? state?.goalId, ...result, policy, stored,
    contractRevision: state?.contract?.revision ?? 0, target: state?.contract?.target ?? '',
    candidate: roundCandidateOf(state, tickets) }) }
}

/** Preserve the required next implementation round, including an exhausted wait written by older builds. */
export function pendingReworkOf(state, node = undefined) {
  if (state?.rework) return state.rework
  const failure = node ?? (state?.nodes ?? []).find(entry => entry.lastError?.class === 'code-defect'
    && ['failed', 'blocked', 'waiting-human'].includes(entry.status))
  if (!failure || failure.lastError?.class !== 'code-defect') return null
  const implement = (state?.nodes ?? []).find(entry => entry.taskRole === 'implement')
  if (!implement) return null
  const next = Number(failure.lastError?.requiredIteration
    ?? failure.lastError?.reasonI18n?.values?.nextIteration ?? (Number(implement.iteration ?? 1) + 1))
  return { failedNodeId: failure.id, requiredIteration: next, failureClass: 'code-defect',
    reason: failure.lastError.reason ?? '', contractRevision: state.contract?.revision ?? 0,
    target: state.contract?.target ?? '' }
}

/** Shared pre-intent/pre-reservation guard. Rework must be explicitly reopened, never erased by a retry. */
export function workflowAdmissionOf(state, node, options = /** @type {any} */ ({})) {
  if (state?.roundRecoveryPending || state?.budget?.roundAdjustmentPending) {
    return { ok: false, reason: 'round-adjustment-pending', limit: 'iterations',
      allowed: roundLimitsOf({ state, ...options }).effective }
  }
  const pending = pendingReworkOf(state)
  if (pending) return { ok: false, reason: 'rework-required',
    limit: 'iterations', allowed: roundLimitsOf({ state, ...options }).effective, requiredIteration: pending.requiredIteration }
  if (node?.taskRole === 'implement') {
    const allowed = roundLimitsOf({ state, ...options }).effective
    if (Number(node.iteration ?? 1) > allowed) return { ok: false, reason: 'budget',
      limit: 'iterations', allowed, requiredIteration: Number(node.iteration ?? 1) }
  }
  return { ok: true }
}

/** Pure retry read model. Complete Run facts take precedence over the thin engine index, supplied by the caller. */
export function retryEligibilityOf(state, node, { goal, workflow, tickets = [], runs = [], readProblem = '', factsUnavailable = false } = /** @type {any} */ ({})) {
  const rounds = roundLimitsOf({ goal, state, workflow, tickets })
  const rework = pendingReworkOf(state, node)
  const relatedTickets = tickets.filter(ticket => (ticket?.workflow?.goalId ?? ticket?.goalId) === (goal?.id ?? state.goalId)
    && ticket?.workflow?.nodeId === node?.id)
  const ticketIds = new Set([node?.ticketId, node?.previousTicketId, ...relatedTickets.map(ticket => ticket.id),
    ...(state?.intentions ?? []).filter(entry => entry.nodeId === node?.id).map(entry => entry.ticketId)].filter(Boolean))
  const relatedRuns = runs.filter(run => ticketIds.has(run.ticketId))
  const reservations = (state?.budget?.reservations ?? []).filter(entry => entry.nodeId === node?.id)
  const snapshot = roundDigest({ rounds: rounds.snapshot, node, rework, reservations,
    tickets: relatedTickets, runs: relatedRuns, goalState: goal?.state ?? '', stopped: goal?.stopped === true,
    readProblem, factsUnavailable })
  const deny = (reasonCode, reason) => {
    const values = reasonCode === 'workflow.iteration-limit' ? { limit: String(rounds.effective) }
      : reasonCode === 'goals.node-run-slot-pending' ? { nodeId: String(node?.id ?? '') } : undefined
    return { allowed: false, reasonCode, reason, snapshot,
      reasonI18n: { code: reasonCode, ...(values ? { values } : {}) },
      kind: rework ? 'rework' : 'verification', ...(rework ? { requiredIteration: rework.requiredIteration } : {}) }
  }
  if (readProblem || state?.status === 'blocked' || factsUnavailable) return deny('workflow.retry-ledger-unavailable', '台账或完整运行事实不可核对：先恢复原件')
  if (rounds.pending) return deny('workflow.round-adjustment-pending', '轮次调额尚未一致提交：先核对原请求回执')
  if (goal?.state === 'done' || state?.status === 'completed') return deny('workflow.retry-goal-done', '目标已收口：不能重试')
  if (goal?.stopped || ['queued', 'stopped'].includes(goal?.state) || state?.status === 'stopped') return deny('workflow.retry-goal-inactive', '目标已停止或排队：先显式恢复目标')
  if (!node || !['failed', 'blocked', 'waiting-human', 'waiting-external'].includes(node.status)) return deny('workflow.retry-node-state', '节点当前状态不能重试')
  if (node.assistance && !node.assistance.answer && node.status === 'waiting-external')
    return deny('workflow.retry-node-state', '等待协助返回，不能重复派发父节点')
  if (node.kind === 'human') return deny('workflow.retry-human-decision', '人工节点须走原确认或签收入口，不能用重试代替决定')
  if (node.dispatchGuard && node.dispatchGuard.status !== 'allowed') return deny('workflow.retry-role-guard', '先处理岗位守卫，不能用重试绕过确认或改派')
  if (reservations.some(entry => ['reserved', 'unknown'].includes(entry.state)) || state?.budget?.accountingHolds?.length) {
    return deny('goals.node-run-slot-pending', '先核对原运行预留及用量落账，不能重复派发')
  }
  if (reservations.some(entry => entry.kind === 'program' && entry.programReconciliation?.outcome === 'consumed')) {
    return deny('workflow.program-consumed', '该程序动作已确认发生：不能重复执行')
  }
  for (const run of relatedRuns) {
    const ticket = tickets.find(entry => entry.id === run.ticketId)
    // A consumed operator reconciliation is the operator's own confirmation that the run happened and exited.
    const operatorConfirmed = reservations.some(entry => entry.kind !== 'program' && entry.runId === run.id
      && entry.runReconciliation?.outcome === 'consumed')
    if (!operatorConfirmed && runNeedsExitVerification(run, ticket) && !ticket?.links?.runChecks?.[run.id]) {
      return deny('workflow.retry-exit-unconfirmed', '原运行退出未确认：先核对完整 Run 和预留')
    }
    if (['running', 'working', 'preparing', 'answered'].includes(run.status)) return deny('workflow.retry-exit-unconfirmed', '原运行仍在执行：不能重复派发')
  }
  if (relatedTickets.some(ticket => ['queued', 'preparing', 'running', 'working', 'awaiting-answer'].includes(ticket.status)
    || (ticket.runId && !relatedRuns.some(run => run.id === ticket.runId)))) return deny('workflow.retry-exit-unconfirmed', '原工单或运行仍待核对：不能重复派发')
  if (rework) {
    if (Number(rework.requiredIteration) > rounds.effective) return deny('workflow.iteration-limit', '达到轮次上限：返工需要新实施轮次，请先授权调额')
    if (String(rework.target ?? '') !== String(state.contract?.target ?? '')
      || Number(rework.contractRevision) !== Number(state.contract?.revision ?? 0)) return deny('workflow.retry-candidate-changed', '返工绑定的契约或候选已变：先重新核对')
    return { allowed: true, kind: 'rework', requiredIteration: Number(rework.requiredIteration), snapshot, reasonCode: '', reason: '', reasonI18n: null }
  }
  if (node.independent === true || (node.bindsTarget === true
    && ['verify-acs', 'validate-acs', 'full-verify', 'final-check'].includes(node.taskRole))) {
    if (!state.contract?.confirmedAt || !state.contract?.target) return deny('workflow.retry-candidate-unconfirmed', '先确认本次被测版本')
    if ((state.nodes ?? []).some(entry => entry.taskRole === 'implement')) {
      const candidate = roundCandidateOf(state, tickets)
      if (!candidate?.commit || candidate.commit !== state.contract.target) return deny('workflow.retry-candidate-unconfirmed', '冻结候选缺失或不匹配：不能重试验证')
    }
  }
  const ticketLimit = limitOf(state?.budget, 'tickets')
  if (node.kind === 'bot' && ticketLimit !== null && Number(state?.budget?.tickets ?? 0) >= ticketLimit) {
    return deny('workflow.retry-ticket-limit', '工单额度已耗尽：不能创建新的验证工单')
  }
  return { allowed: true, kind: 'verification', snapshot, reasonCode: '', reason: '', reasonI18n: null }
}

// A ticket rerun and a workflow retry must both wait for the same operator decision.
export function hasUnknownNodeRun(state, nodeId) {
  return Boolean(nodeId && state?.budget?.reservations?.some(entry => entry?.nodeId === nodeId
    && entry.kind !== 'program' && entry.state === 'unknown'))
}

/**
 * One settlement rule shared by embedded and independent workflows: confirmed not started → released; unconfirmed exit
 * or unknown start status → unknown; every started terminal attempt (success or explicit failure) → consumed.
 * @param {{ status?: string, run?: any, notStarted?: boolean, ticket?: any }} [input]
 */
export function settlementOutcomeOfTicket({ status = '', run, notStarted = false, ticket } = /** @type {any} */ ({})) {
  if (notStarted) return { outcome: 'released', reason: 'not-started' }
  const ticketStatus = textField(status)
  if (isObject(run)) {
    if (runExitUnconfirmed(run) || runNeedsExitVerification(run, ticket)) return { outcome: 'unknown', reason: 'exit-unconfirmed' }
    return { outcome: 'consumed', reason: 'started' }
  }
  if (['interrupted', 'unknown'].includes(ticketStatus)) return { outcome: 'unknown', reason: 'exit-unconfirmed' }
  if (['queued', 'preparing', 'ready', 'working', 'running', 'awaiting-answer', 'dry-run'].includes(ticketStatus)) {
    return { outcome: 'unknown', reason: 'start-unknown' }
  }
  return { outcome: 'consumed', reason: 'terminal-ticket' }
}

export function attemptOwnerProblem(state, reservation, binding = /** @type {any} */ ({})) {
  const goalId = textField(binding.goalId)
  const nodeId = textField(binding.nodeId)
  const ticketId = textField(binding.ticketId)
  const runId = textField(binding.runId)
  const stateGoal = textField(state?.goalId)
  const storedGoal = textField(reservation.goalId)
  if (goalId && stateGoal && goalId !== stateGoal) {
    return { ok: false, reason: 'owner-mismatch', field: 'goal', detail: `预留属于目标 ${stateGoal}，不是 ${goalId}` }
  }
  if (storedGoal && stateGoal && storedGoal !== stateGoal) {
    return { ok: false, reason: 'owner-mismatch', field: 'goal', detail: `预留目标 ${storedGoal} 与台账目标 ${stateGoal} 不一致` }
  }
  if (goalId && storedGoal && goalId !== storedGoal) {
    return { ok: false, reason: 'owner-mismatch', field: 'goal', detail: `预留属于目标 ${storedGoal}，不是 ${goalId}` }
  }
  const intentions = Array.isArray(state?.intentions) ? state.intentions : []
  const intention = intentions.find(entry => entry?.key === reservation.id)
  const storedNode = textField(reservation.nodeId)
  const intentionNode = textField(intention?.nodeId)
  if (nodeId && storedNode && nodeId !== storedNode) {
    return { ok: false, reason: 'owner-mismatch', field: 'node', detail: `预留属于节点 ${storedNode}，不是 ${nodeId}` }
  }
  if (nodeId && intentionNode && nodeId !== intentionNode) {
    return { ok: false, reason: 'owner-mismatch', field: 'node', detail: `意图属于节点 ${intentionNode}，不是 ${nodeId}` }
  }
  if (storedNode && intentionNode && storedNode !== intentionNode) {
    return { ok: false, reason: 'owner-mismatch', field: 'node', detail: `预留节点 ${storedNode} 与意图节点 ${intentionNode} 不一致` }
  }
  const storedTicket = textField(reservation.ticketId)
  const intentionTicket = textField(intention?.ticketId)
  if (ticketId && storedTicket && ticketId !== storedTicket) {
    return { ok: false, reason: 'owner-mismatch', field: 'ticket', detail: `预留属于工单 ${storedTicket}，不是 ${ticketId}` }
  }
  if (ticketId && intentionTicket && ticketId !== intentionTicket) {
    return { ok: false, reason: 'owner-mismatch', field: 'ticket', detail: `意图属于工单 ${intentionTicket}，不是 ${ticketId}` }
  }
  if (storedTicket && intentionTicket && storedTicket !== intentionTicket) {
    return { ok: false, reason: 'owner-mismatch', field: 'ticket', detail: `预留工单 ${storedTicket} 与意图工单 ${intentionTicket} 不一致` }
  }
  const storedRun = textField(reservation.runId)
  if (runId && storedRun && runId !== storedRun) {
    return { ok: false, reason: 'owner-mismatch', field: 'run', detail: `预留已绑定运行 ${storedRun}，不是 ${runId}` }
  }
  if (reservation.kind === 'program' && (ticketId || runId)) {
    return { ok: false, reason: 'owner-mismatch', field: 'reservation', detail: '程序槽位不占模型预算，不能按 worker 尝试结算' }
  }
  return { ok: true, intention }
}

/**
 * Bind an attempt reservation (and its intention) to the goal/node/ticket/run identities it belongs to. Missing fields
 * are filled once; any later conflicting identity is refused instead of being silently overwritten.
 * @param {any} state
 * @param {{ id: string, goalId?: string, nodeId?: string, ticketId?: string, runId?: string, now?: string }} [input]
 */
export function bindAttemptInState(state, { id, goalId = '', nodeId = '', ticketId = '', runId = '',
  now = new Date().toISOString() } = /** @type {any} */ ({})) {
  const budget = budgetOf(state)
  const reservation = (budget.reservations ?? []).find(entry => entry.id === id)
  if (!reservation) return { ok: false, reason: 'unknown-reservation' }
  const binding = { goalId, nodeId, ticketId, runId }
  const owner = attemptOwnerProblem(state, reservation, binding)
  if (!owner.ok) return owner
  const goal = textField(goalId)
  const node = textField(nodeId)
  const ticket = textField(ticketId)
  const run = textField(runId)
  if (goal && !textField(reservation.goalId)) reservation.goalId = goal
  if (node && !textField(reservation.nodeId)) reservation.nodeId = node
  if (ticket && !textField(reservation.ticketId)) reservation.ticketId = ticket
  if (run && !textField(reservation.runId)) reservation.runId = run
  reservation.identityBoundAt = now
  const intention = owner.intention
  if (intention) {
    if (goal && !textField(intention.goalId)) intention.goalId = goal
    if (node && !textField(intention.nodeId)) intention.nodeId = node
    if (ticket && !textField(intention.ticketId)) intention.ticketId = ticket
    if (run && !textField(intention.runId)) intention.runId = run
  }
  return { ok: true, reservation, intention }
}

/**
 * Shared business constraints for embedded Engine workflows and the independent kernel legacy runtime.
 * The pure helpers mutate one ledger state so both implementations charge, refuse and settle identically.
 * @param {any} state
 * @param {{ key?: string, nodeId?: string, actionKind?: string, inputDigest?: string, params?: any,
 *   now?: string }} [input]
 */
export function planIntentionInState(state, { key, nodeId, actionKind, inputDigest = '', params = {},
  now = new Date().toISOString() } = {}) {
  const node = (state.nodes ?? []).find(entry => String(entry.id) === String(nodeId))
  const admission = workflowAdmissionOf(state, node)
  if (!admission.ok) return admission
  const existing = (state.intentions ?? []).find(entry => entry.key === key)
  if (existing) return { ok: true, created: false, intention: existing }
  const budget = budgetOf(state)
  if (actionKind === 'dispatch-node') {
    const limit = limitOf(budget, 'tickets')
    if (limit !== null && Number(budget.tickets ?? 0) >= limit) {
      return { ok: false, reason: 'budget', limit: 'tickets', allowed: limit }
    }
    if (node?.taskRole === 'implement') budget.iterations = Math.max(Number(budget.iterations ?? 0), Number(node.iteration ?? 1))
    budget.tickets = Number(budget.tickets ?? 0) + 1
  }
  const intention = {
    key, nodeId, actionKind, inputDigest,
    params: { ...params },
    status: 'planned',
    ticketId: null, runId: null, outputRefs: [], decisionRefs: [],
    createdAt: now, updatedAt: now,
  }
  state.intentions = [...(state.intentions ?? []), intention]
  return { ok: true, created: true, intention }
}

/**
 * Reserve one worker attempt with the shared budget rules (run limit and unresolved execution holds).
 * @param {any} state
 * @param {{ id: string, nodeId?: string, kind?: string, tokens?: number, accountingHolds?: Set<string>|string[],
 *   goalId?: string, ticketId?: string, runId?: string, now?: string }} [input]
 */
export function reserveAttemptInState(state, { id, nodeId = '', kind = 'worker', tokens = 0,
  accountingHolds = [], goalId = '', ticketId = '', runId = '', now = new Date().toISOString() } = /** @type {any} */ ({})) {
  const admission = workflowAdmissionOf(state, (state.nodes ?? []).find(entry => entry.id === nodeId))
  if (!admission.ok) return admission
  const budget = budgetOf(state)
  const holds = accountingHolds instanceof Set ? accountingHolds : new Set(accountingHolds ?? [])
  const existing = (budget.reservations ?? []).find(entry => entry.id === id)
  const stateGoal = textField(state?.goalId)
  const requestedGoal = textField(goalId)
  if (requestedGoal && stateGoal && requestedGoal !== stateGoal) {
    return { ok: false, reason: 'owner-mismatch', field: 'goal', detail: `预留属于目标 ${stateGoal}，不是 ${requestedGoal}` }
  }
  if (holds.has(id) || budget.accountingHolds?.includes(id)) {
    return { ok: false, reason: 'budget', limit: 'agentRuns', allowed: 0, detail: '运行用量落账未完成：先核对并结算原运行' }
  }
  if (existing) {
    const owner = attemptOwnerProblem(state, existing, {
      goalId: requestedGoal || stateGoal, nodeId, ticketId,
      ...(existing.state === 'reserved' ? { runId } : {}),
    })
    if (!owner.ok) return owner
    // An operator-confirmed consumed run already happened: the same run must not be re-armed or replayed.
    if (existing.kind !== 'program' && existing.state === 'consumed'
      && existing.runReconciliation?.outcome === 'consumed') {
      return { ok: false, reason: 'consumed', reservation: existing,
        detail: '该运行预留已由人工核对确认运行已发生：同一运行不能重新预留，避免重复执行' }
    }
    // Recovering the same stable action is not a new attempt. A released reservation means the action never started,
    // so the same key may re-arm (and must pass the limit again, because this time it really is a new start).
    if (existing.state !== 'released') {
      const bound = bindAttemptInState(state, { id, goalId: requestedGoal, nodeId, ticketId,
        ...(existing.state === 'reserved' || !textField(existing.runId) ? { runId } : {}), now })
      if (!bound.ok) return bound
      return { ok: true, created: false, reservation: existing }
    }
  }
  const intentions = Array.isArray(state.intentions) ? state.intentions : []
  const intention = intentions.find(entry => entry?.key === id)
  if (nodeId && intention?.nodeId && String(intention.nodeId) !== String(nodeId)) {
    return { ok: false, reason: 'owner-mismatch', field: 'node', detail: `意图属于节点 ${intention.nodeId}，不是 ${nodeId}` }
  }
  if (textField(ticketId) && textField(intention?.ticketId) && textField(intention.ticketId) !== textField(ticketId)) {
    return { ok: false, reason: 'owner-mismatch', field: 'ticket',
      detail: `意图属于工单 ${intention.ticketId}，不是 ${ticketId}` }
  }
  const limit = limitOf(budget, 'agentRuns')
  if (limit !== null && Number(budget.agentRuns ?? 0) >= limit) {
    return { ok: false, reason: 'budget', limit: 'agentRuns', allowed: limit }
  }
  // Unknown exits and failed durable writes are safety holds. Missing token counts are statistics only.
  if (holds.size || budget.accountingHolds?.length || budget.reservations?.some(entry =>
    entry.kind !== 'program' && entry.state === 'unknown')) {
    return { ok: false, reason: 'budget', limit: 'agentRuns', allowed: 0, detail: '运行退出或持久化结果未知，须先核对' }
  }
  if (existing) {
    existing.nodeId = nodeId || existing.nodeId || ''
    existing.kind = kind || existing.kind || 'worker'
    existing.state = 'reserved'
    existing.tokens = Number(tokens) || 0
    existing.at = now
    if (requestedGoal || stateGoal) existing.goalId = requestedGoal || stateGoal
    if (textField(ticketId)) existing.ticketId = textField(ticketId)
    delete existing.runId
    if (textField(runId)) existing.runId = textField(runId)
    delete existing.settledAt
    delete existing.usageReported
    delete existing.reconciledFrom
    delete existing.runReconciliation
    budget.agentRuns = Number(budget.agentRuns ?? 0) + 1
    budget.tokens = Number(budget.tokens ?? 0) + existing.tokens
    return { ok: true, created: true, rearmed: true, reservation: existing }
  }
  const reservation = { id, nodeId, kind, state: 'reserved', tokens: Number(tokens) || 0, at: now,
    ...(requestedGoal || stateGoal ? { goalId: requestedGoal || stateGoal } : {}),
    ...(textField(ticketId) ? { ticketId: textField(ticketId) } : {}),
    ...(textField(runId) ? { runId: textField(runId) } : {}) }
  budget.reservations = [...(budget.reservations ?? []), reservation]
  budget.agentRuns = Number(budget.agentRuns ?? 0) + 1
  budget.tokens = Number(budget.tokens ?? 0) + reservation.tokens
  return { ok: true, created: true, reservation }
}

/**
 * Settle one reserved worker attempt; a missing usage report stays distinct from a numeric total. Optional identity
 * fields are checked against the stored reservation/intention bindings, and one run id may fund at most one attempt.
 * @param {any} state
 * @param {{ id: string, outcome: 'consumed'|'released'|'unknown', tokens?: number, now?: string,
 *   goalId?: string, nodeId?: string, ticketId?: string, runId?: string }} [input]
 */
export function settleAttemptInState(state, { id, outcome, tokens, now = new Date().toISOString(),
  goalId = '', nodeId = '', ticketId = '', runId = '' } = /** @type {any} */ ({})) {
  const budget = budgetOf(state)
  const reservation = (budget.reservations ?? []).find(entry => entry.id === id)
  if (!reservation) return { ok: false, reason: 'unknown-reservation' }
  const binding = { goalId, nodeId, ticketId, runId }
  const owner = attemptOwnerProblem(state, reservation, binding)
  if (!owner.ok) return owner
  const normalizedOutcome = outcome === 'released' ? 'released'
    : outcome === 'unknown' ? 'unknown' : outcome === 'consumed' ? 'consumed' : ''
  if (!normalizedOutcome) return { ok: false, reason: 'invalid-outcome', reservation }
  const wasUnknown = reservation.state === 'unknown'
  const reconcileUnknown = wasUnknown && normalizedOutcome === 'consumed' && reservation.kind !== 'program'
  if (reservation.state !== 'reserved' && !reconcileUnknown) {
    return { ok: true, reservation, unchanged: true, intention: owner.intention }
  }
  const requestedRun = textField(runId)
  if (requestedRun && reservation.kind === 'worker') {
    // Repair turns within the same Run carry their own reservation and usage; a second worker reservation claiming
    // the same Run would double-count the same attempt.
    const duplicate = (budget.reservations ?? []).find(entry => entry !== reservation
      && entry.kind === 'worker' && textField(entry.runId) === requestedRun && entry.state !== 'released')
    if (duplicate) {
      return { ok: false, reason: 'duplicate-run', field: 'run', reservation,
        detail: `运行 ${requestedRun} 已由预留 ${duplicate.id} 结算，不能重复计量` }
    }
  }
  const goal = textField(goalId) || textField(state?.goalId)
  if (goal && !textField(reservation.goalId)) reservation.goalId = goal
  if (textField(nodeId) && !textField(reservation.nodeId)) reservation.nodeId = textField(nodeId)
  if (textField(ticketId) && !textField(reservation.ticketId)) reservation.ticketId = textField(ticketId)
  if (requestedRun && !textField(reservation.runId)) reservation.runId = requestedRun
  const intention = owner.intention
  if (intention) {
    if (goal && !textField(intention.goalId)) intention.goalId = goal
    if (textField(ticketId) && !textField(intention.ticketId)) intention.ticketId = textField(ticketId)
    if (requestedRun && !textField(intention.runId)) intention.runId = requestedRun
  }
  if (reconcileUnknown) {
    // A previously unconfirmed attempt is reconciled only on explicit confirmed evidence; usage already counted at
    // the unknown step is not charged a second time.
    reservation.state = 'consumed'
    reservation.settledAt = now
    reservation.reconciledFrom = 'unknown'
    if (Number.isFinite(tokens) && tokens >= 0) {
      const previous = reservation.usageReported ? Number(reservation.tokens ?? 0) : 0
      const delta = Math.max(0, tokens - previous)
      reservation.usageReported = true
      reservation.tokens = Number(reservation.tokens ?? 0) + delta
      budget.tokens = Number(budget.tokens ?? 0) + delta
    }
    return { ok: true, reservation, reconciled: true, intention }
  }
  reservation.state = normalizedOutcome
  reservation.settledAt = now
  if (reservation.state === 'released') budget.agentRuns = Math.max(0, Number(budget.agentRuns ?? 0) - 1)
  else {
    reservation.usageReported = Number.isFinite(tokens) && tokens >= 0
    if (reservation.usageReported) {
      reservation.tokens = Number(reservation.tokens ?? 0) + tokens
      budget.tokens = Number(budget.tokens ?? 0) + tokens
    }
  }
  return { ok: true, reservation, intention }
}

/**
 * Reserve one independent program slot. A consumed slot confirmed by an operator reconciliation means the external
 * action already happened, so the same action key must not be re-armed; released slots may be re-armed after a check.
 * @param {any} state
 * @param {{ id: string, nodeId?: string, now?: string }} [input]
 */
export function reserveProgramSlotInState(state, { id, nodeId = '', now = new Date().toISOString() } = /** @type {any} */ ({})) {
  const admission = workflowAdmissionOf(state, (state.nodes ?? []).find(entry => entry.id === nodeId))
  if (!admission.ok) return admission
  const budget = budgetOf(state)
  if (typeof id !== 'string' || !id.trim()) return { ok: false, reason: 'invalid', detail: '缺少程序活动标识' }
  const existing = (budget.reservations ?? []).find(entry => entry.id === id)
  if (existing?.kind === 'program') {
    if (existing.state === 'reserved') return { ok: true, created: false, reservation: existing }
    if (existing.state === 'unknown') return { ok: false, reason: 'unknown', reservation: existing }
    if (existing.state === 'consumed' && existing.programReconciliation?.outcome === 'consumed') {
      return { ok: false, reason: 'consumed', reservation: existing,
        detail: '该程序槽位已由人工核对确认外部动作已发生：同一动作键不能重新预留，避免重复执行' }
    }
    if (existing.state === 'consumed' || existing.state === 'released') {
      Object.assign(existing, { nodeId: nodeId || existing.nodeId || '', kind: 'program', state: 'reserved',
        tokens: 0, at: now })
      delete existing.settledAt
      delete existing.usageReported
      // A re-armed slot is a new attempt: a prior operator reconciliation belongs to the previous attempt.
      delete existing.programReconciliation
      return { ok: true, created: true, rearmed: true, reservation: existing }
    }
  }
  const reservation = { id, nodeId, kind: 'program', state: 'reserved', tokens: 0, at: now }
  budget.reservations = [...(budget.reservations ?? []), reservation]
  return { ok: true, created: true, reservation }
}

/**
 * Settle one reserved program slot. A throw/crash leaves the slot reserved so ownership recovery turns it into an
 * unknown occupant instead of freeing it silently.
 * @param {any} state
 * @param {{ id: string, outcome?: 'consumed'|'released'|'unknown', now?: string }} [input]
 */
export function settleProgramSlotInState(state, { id, outcome = 'consumed', now = new Date().toISOString() } = /** @type {any} */ ({})) {
  const budget = budgetOf(state)
  const reservation = (budget.reservations ?? []).find(entry => entry.id === id)
  if (!reservation || reservation.kind !== 'program') return { ok: false, reason: 'unknown-reservation' }
  if (reservation.state !== 'reserved') return { ok: true, reservation }
  reservation.state = outcome === 'released' ? 'released' : outcome === 'unknown' ? 'unknown' : 'consumed'
  reservation.tokens = 0
  reservation.settledAt = now
  if (reservation.state === 'consumed') reservation.usageReported = true
  else delete reservation.usageReported
  return { ok: true, reservation }
}

/**
 * Shared pure constraint for an operator reconciling an unconfirmed program activity slot. Only a program slot in
 * `unknown` can be reconciled: `consumed` confirms the external action happened (the same action key must not be
 * re-armed), `released` confirms it never happened (the slot may be re-armed and clears the prior marker). The node
 * parked on `workflow.program-reconcile` returns to pending and a waiting ledger returns to active. The immutable
 * decision original lives in the caller's record store; same decisionRef replays and a second decision is refused.
 * @param {any} state
 * @param {{ id: string, outcome: 'consumed'|'released', decisionRef: string, actor?: any, reason: string,
 *   at?: string, now?: string, expected?: any }} input
 */
export function reconcileProgramSlotInState(state, { id, outcome, decisionRef, actor, reason, at, now, expected } = /** @type {any} */ ({})) {
  const slotId = typeof id === 'string' ? id.trim() : ''
  if (!slotId) return { ok: false, reason: 'invalid', detail: 'slotId 不能为空' }
  if (outcome !== 'consumed' && outcome !== 'released') {
    return { ok: false, reason: 'invalid-outcome', detail: '程序槽位核对结论只能是 consumed 或 released' }
  }
  const decision = typeof decisionRef === 'string' ? decisionRef : ''
  if (!decision.trim()) return { ok: false, reason: 'invalid', detail: '核对决定 id 不能为空' }
  const text = typeof reason === 'string' ? reason.trim() : ''
  if (!text) return { ok: false, reason: 'invalid', detail: '核对依据不能为空' }
  if (!validWaiverActor(actor)) {
    return { ok: false, reason: 'invalid-actor', detail: '核对操作者（actor）不能为空：须提供非空字符串或含非空字符串字段的对象' }
  }
  const atValue = typeof at === 'string' && at.trim() ? at.trim()
    : typeof now === 'string' && now.trim() ? now.trim() : new Date().toISOString()
  const budget = budgetOf(state)
  const reservation = (budget.reservations ?? []).find(entry => entry.id === slotId)
  if (!reservation || reservation.kind !== 'program') return { ok: false, reason: 'unknown-reservation' }
  const existing = reservation.programReconciliation
  if (existing) {
    if (existing.decisionRef === decision) return { ok: true, created: false, reservation }
    return { ok: false, reason: 'already-reconciled', reservation }
  }
  if (reservation.state !== 'unknown') {
    return { ok: false, reason: reservation.state === 'reserved' ? 'reserved' : 'not-unknown', reservation }
  }
  if (expected && canonicalJson(usageSnapshotOf(reservation)) !== canonicalJson(expected)) {
    return { ok: false, reason: 'changed', reservation }
  }
  reservation.state = outcome
  reservation.tokens = 0
  reservation.settledAt = atValue
  if (outcome === 'consumed') reservation.usageReported = true
  else delete reservation.usageReported
  reservation.programReconciliation = { decisionRef: decision, outcome, actor, at: atValue, reason: text }
  // The node parked on this slot returns to pending so the next tick re-reads facts or retries the action.
  const node = (state.nodes ?? []).find(entry => entry.id === reservation.nodeId)
  if (node && node.status === 'waiting-external' && node.lastError?.reasonI18n?.code === 'workflow.program-reconcile') {
    Object.assign(node, { status: 'pending', retry: false, lastError: null })
    if (state.status === 'waiting') state.status = 'active'
  }
  return { ok: true, created: true, reservation }
}

/**
 * Shared pure constraint for an operator reconciling an unconfirmed worker exit. Only an unknown non-program
 * reservation can be reconciled to consumed (keep and settle existing usage, missing usage stays unknown) or released
 * (return the agentRuns slot and token occupation, clear the usage mark). Both keep the unknown audit snapshot in
 * `runReconciliation`; same decisionRef replays, a second decision is refused.
 * @param {any} state
 * @param {{ id: string, outcome: 'consumed'|'released', decisionRef: string, actor?: any, reason: string,
 *   at?: string, now?: string, expected?: any }} input
 */
export function reconcileAttemptInState(state, { id, outcome, decisionRef, actor, reason, at, now, expected } = /** @type {any} */ ({})) {
  const slotId = typeof id === 'string' ? id.trim() : ''
  const decision = typeof decisionRef === 'string' ? decisionRef.trim() : ''
  const text = typeof reason === 'string' ? reason.trim() : ''
  if (!slotId) return { ok: false, reason: 'invalid', detail: '缺少运行预留标识' }
  if (outcome !== 'consumed' && outcome !== 'released') return { ok: false, reason: 'invalid-outcome' }
  if (!decision) return { ok: false, reason: 'invalid', detail: '核对决定 id 不能为空' }
  if (!text) return { ok: false, reason: 'invalid', detail: '核对依据不能为空' }
  if (text.length > 500) return { ok: false, reason: 'invalid', detail: '核对依据过长（最多 500 个字符）' }
  if (!validWaiverActor(actor)) return { ok: false, reason: 'invalid-actor' }
  const atValue = typeof at === 'string' && at.trim() ? at.trim()
    : typeof now === 'string' && now.trim() ? now.trim() : new Date().toISOString()
  const budget = budgetOf(state)
  const reservation = (budget.reservations ?? []).find(entry => entry.id === slotId)
  if (!reservation || reservation.kind === 'program') return { ok: false, reason: 'unknown-reservation' }
  const existing = reservation.runReconciliation
  if (existing) {
    if (existing.decisionRef === decision) return { ok: true, created: false, reservation }
    return { ok: false, reason: 'already-reconciled', reservation }
  }
  if (reservation.state !== 'unknown') {
    return { ok: false, reason: reservation.state === 'reserved' ? 'reserved' : 'not-unknown', reservation }
  }
  const snapshot = runReconcileSnapshotOf(reservation)
  if (expected && canonicalJson(snapshot) !== canonicalJson(expected)) {
    return { ok: false, reason: 'changed', reservation }
  }
  if (Array.isArray(budget.accountingHolds)) {
    budget.accountingHolds = budget.accountingHolds.filter(entry => entry !== slotId)
  }
  if (outcome === 'released') {
    const tokens = Number(reservation.tokens ?? 0)
    budget.tokens = Math.max(0, Number(budget.tokens ?? 0) - (Number.isFinite(tokens) && tokens > 0 ? tokens : 0))
    budget.agentRuns = Math.max(0, Number(budget.agentRuns ?? 0) - 1)
    reservation.tokens = 0
    delete reservation.usageReported
    reservation.state = 'released'
  } else {
    // Usage already charged at the unknown step stays; a missing report stays explicitly unknown instead of zero.
    if (reservation.usageReported !== true) reservation.usageReported = false
    reservation.state = 'consumed'
  }
  reservation.settledAt = atValue
  reservation.reconciledFrom = 'unknown'
  reservation.runReconciliation = {
    decisionRef: decision, outcome, actor, at: atValue, reason: text, snapshot,
  }
  // The node parked on run-interrupted returns to pending so the next tick re-reads facts (or re-parks consumed runs).
  const node = (state.nodes ?? []).find(entry => entry.id === reservation.nodeId)
  if (node && node.status === 'waiting-external'
    && (node.lastError?.code === 'run-interrupted'
      || node.lastError?.reasonI18n?.code === 'workflow.ticket-run-interrupted-waiting')) {
    Object.assign(node, { status: 'pending', retry: false, lastError: null })
    delete node.runReconcilePending
    if (outcome === 'consumed') {
      // One-shot marker: only the next tick evaluates the old unconfirmed run once and parks the node; an explicit
      // retry afterwards is a new decision and must not be hijacked by this consumed reservation.
      node.runReconcilePending = {
        reservationId: reservation.id,
        decisionRef: reservation.runReconciliation.decisionRef,
        nodeId: node.id,
        ticketId: String(reservation.ticketId ?? ''),
        runId: String(reservation.runId ?? ''),
      }
    }
    if (state.status === 'waiting') state.status = 'active'
  }
  return { ok: true, created: true, reservation }
}

/** T04: the budget block is read through here so an old ledger (no limits/reservations) still behaves. */
export function budgetOf(state) {
  if (!isObject(state.budget)) state.budget = emptyWorkflowState(state.goalId ?? '').budget
  const budget = state.budget
  if (!isObject(budget.limits)) budget.limits = {}
  if (!Array.isArray(budget.reservations)) budget.reservations = []
  for (const key of ['iterations', 'agentRuns', 'tokens', 'stops', 'tickets']) {
    if (!Number.isFinite(Number(budget[key]))) budget[key] = 0
  }
  return budget
}

/** A finite ceiling covers runs/tickets/iterations/stops; everything else means "no configured limit". */
export function limitOf(budget, key) {
  const value = budget?.limits?.[key]
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

/** Missing usage is reported independently of execution safety. */
export function tokenBudgetOf(budget, pendingAccounting = []) {
  const missing = (budget.reservations ?? []).filter(entry => entry.kind !== 'program'
    && ['unknown', 'consumed'].includes(entry.state) && entry.usageReported !== true)
  const unknownUsageAttempts = [...new Set([...missing.map(entry => entry.id),
    ...(budget.accountingHolds ?? []), ...pendingAccounting])]
  return { tokenAccounting: unknownUsageAttempts.length ? 'partial' : 'reported', unknownUsageAttempts }
}

/** Historical usage evidence remains readable for audit. */
export function usageSnapshotOf(reservation) {
  if (!isObject(reservation)) return null
  return {
    id: String(reservation.id ?? ''),
    nodeId: String(reservation.nodeId ?? ''),
    kind: String(reservation.kind ?? ''),
    state: String(reservation.state ?? ''),
    tokens: Number(reservation.tokens ?? 0),
    usageReported: reservation.usageReported === true,
    ...(reservation.settledAt ? { settledAt: String(reservation.settledAt) } : {}),
  }
}

/** Immutable audit snapshot of one worker reservation at the moment an operator reconciles its unknown outcome. */
export function runReconcileSnapshotOf(reservation) {
  if (!isObject(reservation)) return null
  return {
    id: String(reservation.id ?? ''),
    goalId: String(reservation.goalId ?? ''),
    nodeId: String(reservation.nodeId ?? ''),
    ticketId: String(reservation.ticketId ?? ''),
    runId: String(reservation.runId ?? ''),
    kind: String(reservation.kind ?? ''),
    state: String(reservation.state ?? ''),
    tokens: Number(reservation.tokens ?? 0),
    usageReported: reservation.usageReported === true,
    settledAt: String(reservation.settledAt ?? ''),
  }
}

/**
 * Match the one-shot pending marker written when an operator reconciled an unknown worker run as consumed. The marker
 * only matches the exact reservation, decision, ticket, run and node that produced it while the node is still pending;
 * callers consume it on that tick so a later explicit retry starts a fresh attempt instead of being re-parked forever.
 * @param {any} state @param {any} node
 */
export function runReconcilePendingOf(state, node) {
  const marker = node?.runReconcilePending
  if (!isObject(marker) || node?.status !== 'pending' || !textField(node.ticketId)) return null
  if (String(marker.nodeId ?? '') !== String(node.id ?? '')) return null
  if (String(marker.ticketId ?? '') !== String(node.ticketId ?? '')) return null
  const reservation = (state?.budget?.reservations ?? []).find(entry => isObject(entry)
    && entry.id === marker.reservationId)
  if (!reservation || reservation.kind === 'program') return null
  if (String(reservation.nodeId ?? '') !== String(node.id ?? '')) return null
  if (String(reservation.ticketId ?? '') !== String(node.ticketId ?? '')) return null
  if (String(reservation.runId ?? '') !== String(marker.runId ?? '')) return null
  if (reservation.state !== 'consumed' || reservation.reconciledFrom !== 'unknown') return null
  if (reservation.runReconciliation?.outcome !== 'consumed') return null
  if (reservation.runReconciliation?.decisionRef !== marker.decisionRef) return null
  return reservation
}

export class WorkflowStoreError extends Error {
  /** @param {number} status @param {string} message */
  constructor(status, message) {
    super(message)
    this.name = 'WorkflowStoreError'
    this.status = status
  }
}

/** Internal rollback carrier: a rejected waiver returns a structured result without persisting updatedAt. */
class WaiverRejected extends Error {
  constructor(result) { super('waive-rejected'); this.result = result }
}

/** Internal rollback carrier: a refused run reconciliation returns its structured result without writing state. */
class ReconcileRejected extends Error {
  constructor(result) { super('reconcile-rejected'); this.result = result }
}

/** Stable JSON text: keys sorted at every level, so the same record always digests the same. */
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(item => canonicalJson(item)).join(',')}]`
  if (isObject(value)) {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value ?? null)
}

/** Content digest of one record — idempotency and conflict detection, not a signature. */
export function recordDigest(record) {
  return createHash('sha256').update(canonicalJson(record)).digest('hex')
}

export function emptyWorkflowState(goalId, { now = () => new Date().toISOString() } = {}) {
  const at = now()
  return {
    schemaVersion: WORKFLOW_SCHEMA_VERSION,
    goalId,
    revision: 1,
    status: 'active',
    // `outcome` is the AC evaluation (design §7: satisfied / accepted-with-exceptions / incomplete); the endpoint a
    // completed workflow reached (pr-ready / merged / deployed / completed) is a different fact and lives apart.
    outcome: null,
    endpoint: null,
    contract: null,
    nodes: [],
    // AC-033：等待区间与工作流人工动作是可累计的运营事实；它们和节点状态一起持久化，不随 operations 窗口被裁剪。
    // 明细保留上限，但 `waitTotals` 是只看总额的持久累计（明细裁剪时把旧区间折叠成一条 carry，不丢 ms/count）。
    waits: [],
    waitTotals: { count: 0, ms: 0 },
    // M3/T07: convergence findings (one stable record per phenomenon) live with the rest of the control state.
    findings: [],
    intentions: [],
    // Counters stay flat for scripts that already read them (agentRuns is "how many worker attempts were taken");
    // limits and reservations are what make the budget survive restarts and unknown starts (T04/M10).
    budget: { iterations: 0, agentRuns: 0, tokens: 0, stops: 0, tickets: 0, limits: {}, reservations: [] },
    recordRefs: [],
    owner: null,
    createdAt: at,
    updatedAt: at,
  }
}

/** A pid is alive unless the probe says it does not exist; EPERM means it exists but belongs to someone else. */
export function pidAlive(pid) {
  if (!Number.isFinite(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code !== 'ESRCH'
  }
}

/**
 * @typedef {object} WorkflowStoreOptions
 * @property {string} stateDir
 * @property {string} goalId
 * @property {() => string} [now]
 * @property {(pid: number) => boolean} [isAlive]
 * @property {number} [pid] the pid this ledger writes as its owner (tests simulate another engine)
 */

async function lockOwner(lock) {
  try {
    const owner = JSON.parse(await readFile(join(lock, 'owner.json'), 'utf8'))
    if (isObject(owner) && Number.isSafeInteger(owner.pid) && owner.pid > 0 && owner.pid <= 2147483647
      && typeof owner.token === 'string' && owner.token.trim()) return owner
  } catch { /* Missing or damaged identity cannot establish that a lock holder is dead. */ }
  return null
}

export class WorkflowStore {
  /** @param {WorkflowStoreOptions} options */
  constructor({ stateDir, goalId, now = () => new Date().toISOString(), isAlive = pidAlive, pid = process.pid }) {
    if (typeof goalId !== 'string' || !/^[A-Za-z0-9._-]+$/.test(goalId)) {
      throw new WorkflowStoreError(400, `目标 id 不合法：${String(goalId)}`)
    }
    this.goalId = goalId
    this.stateDir = stateDir
    this.dir = join(stateDir, 'workflow', goalId)
    this.recordsDir = join(this.dir, 'records')
    this.file = join(this.dir, 'state.json')
    this.now = now
    this.isAlive = isAlive
    this.pid = pid
    this.queue = serial()
    this.closed = false
    /** The instance this store writes as; `claim()` names it, and every write is fenced by it (F7). */
    this.instanceId = `${goalId}:${pid}`
    /** A corrupt or unknown ledger stays blocked until a person calls `recover()` (F8). */
    this.blocked = false
    this.readProblem = undefined
    this.accountingHolds = new Set()
    /** Ownership generation this instance claimed; every write must still match it on disk (F7/R05). */
    this.generation = /** @type {number|null} */ (null)
    /** @type {ReturnType<typeof emptyWorkflowState>|undefined} */
    this.state = undefined
    /** Active exclusive transaction; nested writes run inline under the one acquired lock. */
    this._tx = null
  }

  /** Load the index, creating it when absent and backing up an unreadable one (same rule as the other ledgers). */
  async load({ readOnly = false } = {}) {
    if (this.closed) throw new WorkflowStoreError(409, '工作流台账已关闭：不能重新加载已关闭的实例')
    if (!readOnly) await mkdir(this.recordsDir, { recursive: true, mode: 0o700 })
    let structureProblem = ''
    try {
      const parsed = JSON.parse(await readFile(this.file, 'utf8'))
      if (!isObject(parsed) || parsed.schemaVersion !== WORKFLOW_SCHEMA_VERSION || parsed.goalId !== this.goalId) {
        throw new Error('unexpected workflow document')
      }
      structureProblem = workflowStructureProblem(parsed)
      if (structureProblem) throw new Error('invalid workflow structure')
      this.state = {
        ...emptyWorkflowState(this.goalId, { now: this.now }),
        ...parsed,
        recordRefs: Array.isArray(parsed.recordRefs) ? parsed.recordRefs : [],
      }
      const budget = budgetOf(this.state)
      // A journal written before the first ledger patch still blocks dispatch after a crash. Reading never repairs it.
      const journalPending = await stat(join(this.dir, 'round-adjustment.json')).then(() => true,
        error => { if (error?.code === 'ENOENT') return false; return true })
      if (journalPending || budget.roundAdjustmentPending) this.state.roundRecoveryPending = true
      else delete this.state.roundRecoveryPending
      for (const id of budget.accountingHolds ?? []) this.accountingHolds.add(id)
      // 旧台账没有 waitTotals：从明细重建一次，避免 window=all 把已有等待读成 0。
      if (!isObject(this.state.waitTotals)) this.state.waitTotals = { count: 0, ms: 0 }
      if (!Number(this.state.waitTotals.count) && Array.isArray(this.state.waits) && this.state.waits.length) {
        this.state.waitTotals.count = this.state.waits
          .reduce((sum, entry) => sum + (Number(entry?.count) > 0 ? Number(entry.count) : 1), 0)
        this.state.waitTotals.ms = this.state.waits
          .reduce((sum, entry) => sum + (Number.isFinite(Number(entry?.ms)) ? Number(entry.ms) : 0), 0)
      }
      this.blocked = this.state.status === 'blocked'
      this.readProblem = undefined
      return { created: false }
    } catch (error) {
      if (readOnly) {
        this.state = emptyWorkflowState(this.goalId, { now: this.now })
        this.state.status = 'blocked'
        this.blocked = true
        this.readProblem = structureProblem ? `工作流台账结构损坏（${structureProblem}），预算与验证状态不可核对`
          : error?.code === 'ENOENT' ? '工作流台账缺失，无法核对当前验证状态' : '工作流台账不可读，无法核对当前验证状态'
        return { created: false, unavailable: true }
      }
      if (error && typeof error.code === 'string' && error.code !== 'ENOENT') throw error
      const corrupt = Boolean(error && error.code !== 'ENOENT')
      // F8/设计第 8 节：损坏或未知 schema 保留现场并阻塞，不能重置成空台账继续推进；恢复要显式调用 `recover()`。
      if (corrupt) await copyFileDurable(this.file, join(this.dir, `state.corrupt-${Date.now()}.json`))
      this.state = emptyWorkflowState(this.goalId, { now: this.now })
      this.state.status = corrupt ? 'blocked' : 'active'
      this.blocked = corrupt
      await this.write()
      return { created: true, corrupt }
    }
  }

  get loaded() { return Boolean(this.state) }

  ensureLoaded() {
    if (this.closed) throw new WorkflowStoreError(409, '工作流台账已关闭：引擎停止后本实例不能再写')
    if (!this.state) throw new WorkflowStoreError(503, '工作流台账尚未加载')
    return this.state
  }

  /** The engine that owned this ledger was stopped: later writes are dropped instead of overwriting the next one. */
  close() { this.closed = true }

  /** One serialized read-modify-write; the mutator's return value is passed through. Writes are fenced (F7). */
  _serial(fn) {
    if (this._tx) return Promise.resolve().then(fn)
    return this.queue(fn)
  }

  /**
   * Hold the ledger file lock across one complete transaction. Nested store writes run inline under the same lock
   * and are fenced on each write, so checks cannot be raced by another writer between read and commit.
   */
  async exclusive(fn) {
    this.ensureLoaded()
    if (this._tx) return fn()
    return this.queue(async () => {
      this.ensureLoaded()
      await this.assertWritable()
      const release = await this.acquireLock()
      try {
        await this.load({ readOnly: true })
        if (this.readProblem) {
          throw new WorkflowStoreError(409, `验证台账不可核对：${this.readProblem}，不能执行事务`)
        }
        await this.assertWritable()
        this._tx = { depth: 1 }
        return await fn()
      } finally {
        this._tx = null
        await release()
      }
    })
  }

  async atomic(mutate) {
    this.ensureLoaded()
    return this._serial(async () => {
      await this.assertWritable()
      const current = this.state, rollback = captureRollback(current)
      try {
        const result = await mutate(current)
        current.updatedAt = this.now()
        await this.writeFenced()
        return result
      } catch (error) {
        this.state = current
        rollback()
        throw error
      }
    })
  }

  /**
   * F7/R05: a write is only allowed for the live owner **of this generation**. Comparing pids cannot tell two
   * instances in one process apart, and rewriting the owner on every write would let a stale writer un-fence the
   * current one; the generation on disk is the fence.
   */
  async assertWritable() {
    this.ensureLoaded()
    if (this.blocked || this.state?.status === 'blocked') {
      throw new WorkflowStoreError(409, '验证台账损坏或版本未知：已保留备份并处于只读阻塞状态，需要人工恢复（recover）后才能继续')
    }
    const owner = await this.ownerOnDisk()
    if (!owner || owner.instanceId !== this.instanceId || Number(owner.generation) !== Number(this.generation)) {
      throw new WorkflowStoreError(409, `验证台账的所有权已变（当前实例 ${owner?.instanceId ?? '无'} 第 ${owner?.generation ?? 0} 代）：本实例不能写入，需要重新 claim`)
    }
  }

  /**
   * The generation fence must survive the gap between the check and the write (R02 of the re-acceptance): a claim from
   * another instance between them used to be overwritten by the stale write. The lock is held across read → verify →
   * rename, so claiming (which takes the same lock) cannot interleave.
   */
  async writeFenced() {
    this.ensureLoaded()
    if (this._tx) {
      await this.assertWritable()
      const budget = budgetOf(this.state)
      if (this.accountingHolds.size || Array.isArray(budget.accountingHolds)) budget.accountingHolds = [...this.accountingHolds].sort()
      await this.write()
      return
    }
    const release = await this.acquireLock()
    try {
      const owner = await this.ownerOnDisk()
      if (!owner || owner.instanceId !== this.instanceId || Number(owner.generation) !== Number(this.generation)) {
        throw new WorkflowStoreError(409, `验证台账的所有权已变（当前实例 ${owner?.instanceId ?? '无'} 第 ${owner?.generation ?? 0} 代）：本实例不能写入，需要重新 claim`)
      }
      const budget = budgetOf(this.state)
      if (this.accountingHolds.size || Array.isArray(budget.accountingHolds)) budget.accountingHolds = [...this.accountingHolds].sort()
      await this.write()
    } finally {
      await release()
    }
  }

  /** Lifecycle writes also change local ownership flags; a rejected persistence must restore both graphs. */
  ownershipRollback() {
    const state = this.state, rollback = captureRollback(state)
    const { instanceId, generation, blocked, readProblem } = this
    return () => {
      this.state = state
      rollback()
      Object.assign(this, { instanceId, generation, blocked, readProblem })
    }
  }

  /** Keep the fence monotonic even when releasing clears owner; a stable goal instance id must not revive old writers. */
  nextOwnershipGeneration(owner) {
    const generation = Math.max(this.state.ownerGeneration ?? 0, owner?.generation ?? 0) + 1
    if (!Number.isSafeInteger(generation) || generation < 1) {
      throw new WorkflowStoreError(409, '工作流所有权代号已超出安全范围：请人工核对，不能复用旧代号')
    }
    return generation
  }

  /** Explicit human recovery of a blocked ledger; the backup stays on disk for inspection. */
  async recover({ reason = '', at = this.now() } = {}) {
    this.ensureLoaded()
    return this.queue(async () => {
      this.ensureLoaded()
      if (!this.blocked && this.state?.status !== 'blocked') return { ok: true, recovered: false }
      const release = await this.acquireLock()
      const rollback = this.ownershipRollback()
      try {
        const disk = await this.ownerOnDisk()
        const owner = disk === undefined ? this.state.owner : disk
        // Only the writer that already owns a generation may recover; a recovered ledger hands out the next generation.
        if (owner && (owner.instanceId !== this.instanceId || Number(owner.generation) !== Number(this.generation))) {
          throw new WorkflowStoreError(409, `验证台账的所有权已变（当前实例 ${owner.instanceId ?? '无'} 第 ${owner.generation ?? 0} 代）：本实例无权恢复`)
        }
        this.blocked = false
        this.state.status = 'active'
        this.state.recoveredAt = String(at)
        this.state.recoveryReason = String(reason ?? '').slice(0, 500)
        this.generation = this.nextOwnershipGeneration(owner)
        this.state.ownerGeneration = this.generation
        this.state.owner = { instanceId: this.instanceId, pid: this.pid, generation: this.generation, at }
        this.state.updatedAt = this.now()
        await this.write()
        return { ok: true, recovered: true }
      } catch (error) {
        rollback()
        throw error
      } finally { await release() }
    })
  }

  /** `recover()` is the one write that must be allowed while blocked: it is what unblocks. */
  assertWritableHolds() {
    const owner = this.state?.owner
    if (!owner) return
    if (owner.instanceId !== this.instanceId || Number(owner.generation) !== Number(this.generation)) {
      throw new WorkflowStoreError(409, `验证台账的所有权已变（当前实例 ${owner?.instanceId ?? '无'} 第 ${owner?.generation ?? 0} 代）：本实例无权恢复`)
    }
  }

  /**
   * Take ownership of this goal directory. Refused while another live pid holds it; the same pid (an engine restart in
   * this process) and a dead pid are both reclaimable.
   */
  async claim(instanceId = String(process.pid)) {
    this.ensureLoaded()
    return this.queue(async () => {
      this.ensureLoaded()
      // R05: claim is a read-modify-write; two claims interleaving after the owner read would both succeed. A directory
      // lock serializes exactly the claim, and the generation it bumps fences every later writer.
      const release = await this.acquireLock()
      const rollback = this.ownershipRollback()
      try {
        // A preload may precede the previous writer's final settlement. Take over its complete latest ledger,
        // not just its generation, or this claim can erase budget charges and evidence saved after the preload.
        await this.load({ readOnly: true })
        if (this.readProblem) throw new WorkflowStoreError(409, `不能接管：${this.readProblem}，请恢复原件后重新核对`)
        const owner = this.state.owner
        // A different live process owns it: refuse. A new instance of this same process may take over (an engine
        // restart) — the bumped generation is what fences the old instance afterwards.
        if (owner && this.isAlive(owner.pid) && owner.pid !== this.pid) {
          return { ok: false, owner }
        }
        // A previous owner may have started a worker whose settlement never reached disk. Keep that unknown cost
        // frozen; a planned/created intention without a running node remains a recoverable, never-started reservation.
        if (this.generation === null || (owner && (owner.instanceId !== this.instanceId || Number(owner.generation) !== Number(this.generation)))) {
          const budget = budgetOf(this.state)
          for (const reservation of budget.reservations) {
            if (reservation.state !== 'reserved') continue
            const node = (this.state.nodes ?? []).find(entry => entry.id === reservation.nodeId)
            const intention = (this.state.intentions ?? []).find(entry => entry.key === reservation.id
              || String(reservation.id).startsWith(`${entry.key}:`))
            const started = node?.ticketId && !['pending', 'dispatching'].includes(node.status)
              || ['running', 'finished', 'failed'].includes(intention?.status)
              // Collaboration runs reserve before invoking the backend and have no node/intention row here; a crash
              // cannot prove they never started, so they stay occupied as unknown like any other interrupted attempt.
              || String(reservation.id ?? '').startsWith('collaboration:')
              // A program slot was reserved immediately before the external/program action; an owner change cannot
              // prove the action never started, so it keeps occupying the pool as unknown.
              || reservation.kind === 'program'
            if (started) Object.assign(reservation, { state: 'unknown', usageReported: false, settledAt: this.now() })
          }
        }
        this.instanceId = String(instanceId)
        this.generation = this.nextOwnershipGeneration(owner)
        this.state.ownerGeneration = this.generation
        this.state.owner = { instanceId: this.instanceId, pid: this.pid, generation: this.generation, at: this.now() }
        this.state.updatedAt = this.now()
        await this.write()
        return { ok: true, owner: this.state.owner }
      } catch (error) {
        rollback()
        throw error
      } finally {
        await release()
      }
    })
  }

  /** Reclaim only a positively identified dead holder, serializing reclaimers so one cannot remove another's new lock. */
  async reclaimDeadLock(lock) {
    const guard = join(this.dir, 'owner.reclaim.lock')
    try { await mkdir(guard, { mode: 0o700 }) }
    catch (error) { if (error?.code === 'EEXIST') return; throw error }
    try {
      const owner = await lockOwner(lock)
      const age = await stat(lock).then(info => Date.now() - info.mtimeMs, () => 0)
      if (owner && !pidAlive(owner.pid) && age > 10_000) await rm(lock, { recursive: true, force: true })
    } finally { await rm(guard, { recursive: true, force: true }).catch(() => {}) }
  }

  /** A live or unidentified lock is never stolen by age; each release belongs only to its own random token. */
  async acquireLock({ timeoutMs = 2000 } = {}) {
    const lock = join(this.dir, 'owner.lock')
    const started = Date.now()
    for (;;) {
      let acquired = false
      try {
        await mkdir(lock, { recursive: false, mode: 0o700 })
        acquired = true
      } catch (error) {
        if (!error || error.code !== 'EEXIST') throw error
      }
      if (acquired) {
        // This is the actual mutex process, not the simulated/claimed ledger pid. No writer runs before it is recorded.
        const token = randomBytes(16).toString('hex')
        try { await writeFileDurable(join(lock, 'owner.json'), JSON.stringify({ pid: process.pid, token }), { flag: 'wx', mode: 0o600 }) }
        catch (error) { await rm(lock, { recursive: true, force: true }).catch(() => {}); throw error }
        return async () => {
          const owner = await lockOwner(lock)
          if (owner?.pid === process.pid && owner.token === token) await rm(lock, { recursive: true, force: true }).catch(() => {})
        }
      }
      const age = await stat(lock).then(info => Date.now() - info.mtimeMs, () => 0)
      if (age > 10_000) await this.reclaimDeadLock(lock)
      if (Date.now() - started > timeoutMs) throw new WorkflowStoreError(409, '取所有权锁超时：台账正在写入或锁身份待核对，请确认相关实例退出后人工核对未知锁')
      await new Promise(resolve => setTimeout(resolve, 10))
    }
  }

  /** The owner recorded by whoever wrote the file last, or undefined when the file is missing/unreadable. */
  async ownerOnDisk() {
    try {
      const parsed = JSON.parse(await readFile(this.file, 'utf8'))
      return parsed && typeof parsed === 'object' ? (parsed.owner ?? null) : null
    } catch { return undefined }
  }

  /** Release ownership when the engine stops; a later claim sees no owner. */
  async release() {
    this.ensureLoaded()
    return this.queue(async () => {
      const rollback = this.ownershipRollback()
      try {
        const owner = this.state.owner
        if (owner && owner.instanceId === this.instanceId && Number(owner.generation) === Number(this.generation)) {
          this.state.owner = null
          this.state.updatedAt = this.now()
          await this.writeFenced()
        }
        this.generation = null
        return { ok: true }
      } catch (error) {
        rollback()
        throw error
      }
    })
  }

  /**
   * T04: mutate one node. Every controller write goes through the same fence as the rest of the ledger, so a stale
   * instance can never rewrite the nodes another instance is driving (AC-018).
   * @param {string} nodeId
   * @param {object} patch
   */
  async patchNode(nodeId, patch) {
    return this.atomic(state => this.applyNodePatch(state, nodeId, patch))
  }

  /**
   * Apply one node patch to an in-memory ledger state. Callers must already hold the store queue (patchNode) or be
   * inside commitRecord's serialized transaction, so the node change and its decision record land in one write.
   * @param {any} state
   * @param {string} nodeId
   * @param {object} patch
   */
  applyNodePatch(state, nodeId, patch) {
    const node = (state.nodes ?? []).find(entry => entry.id === nodeId)
    if (!node) { const error = new WorkflowStoreError(404, `工作流节点不存在：${nodeId}`); throw error }
    const at = this.now()
    const waiting = status => status === 'waiting-human' || status === 'waiting-external'
    const next = { ...patch }
    // AC-033：进入等待时记开始时间，离开等待时把区间落到 state.waits。等待是外部/人工阻塞，不折算成人工劳动。
    if (waiting(next.status ?? node.status) && !waiting(node.status) && !node.waitingSince) next.waitingSince = at
    if (!waiting(next.status ?? node.status) && node.waitingSince) {
      const from = Date.parse(node.waitingSince)
      const to = Date.parse(at)
      if (Number.isFinite(from) && Number.isFinite(to) && to >= from) {
        appendWait(state, {
          nodeId: node.id,
          status: node.status,
          reason: String(next.lastError?.reason ?? node.lastError?.reason ?? '').slice(0, 300),
          from: node.waitingSince, to: at, ms: to - from,
        })
      }
      next.waitingSince = null
    }
    Object.assign(node, next, { updatedAt: at })
    return node
  }

  /**
   * T04: the intention is written before the Ticket exists and carries the action key, so a crash after creation is
   * reconciled by key instead of creating a second Ticket (AC-018/022).
   * @param {{ key: string, nodeId: string, actionKind: string, inputDigest?: string, params?: object }} input
   */
  async planIntention({ key, nodeId, actionKind, inputDigest = '', params = {} }) {
    return this.atomic(state => planIntentionInState(state, { key, nodeId, actionKind, inputDigest, params, now: this.now() }))
  }

  /**
   * Advance one intention (planned → created → running → finished/released/failed). Already-finished intentions are
   * returned untouched: repeating an answer must not replay the external action (AC-022).
   * @param {string} key
   * @param {object} patch
   */
  async setIntention(key, patch) {
    return this.atomic(state => {
      const intention = (state.intentions ?? []).find(entry => entry.key === key)
      if (!intention) return null
      if (intention.status === 'finished' || intention.status === 'released') return intention
      Object.assign(intention, patch, { updatedAt: this.now() })
      return intention
    })
  }

  /**
   * T04/M10: reserve one worker attempt **before** it starts. `unknown` (crash between reserve and observed start)
   * keeps the budget consumed — the only safe reading when the side effect may have happened.
   * @param {{ id: string, nodeId?: string, kind?: string, tokens?: number, goalId?: string, ticketId?: string,
   *   runId?: string }} input
   */
  async reserveAttempt({ id, nodeId = '', kind = 'worker', tokens = 0, goalId = '', ticketId = '', runId = '' }) {
    return this.atomic(state => reserveAttemptInState(state, { id, nodeId, kind, tokens, goalId, ticketId, runId,
      accountingHolds: this.accountingHolds, now: this.now() }))
  }

  /**
   * Persist the ticket/run binding of one reserved attempt so later settlement can prove ownership.
   * @param {{ id: string, goalId?: string, nodeId?: string, ticketId?: string, runId?: string }} input
   */
  async bindAttempt({ id, goalId = '', nodeId = '', ticketId = '', runId = '' }) {
    return this.atomic(state => bindAttemptInState(state, { id, goalId, nodeId, ticketId, runId, now: this.now() }))
  }

  /**
   * Independent program activity (an action outside an Agent Run) occupies the shared concurrency pool without
   * consuming Agent starts or model tokens. A consumed/released slot can be re-armed by an explicit retry; an unknown
   * slot must be reconciled instead of replayed blindly.
   * @param {{ id: string, nodeId?: string }} input
   */
  async reserveProgramSlot({ id, nodeId = '' }) {
    return this.atomic(state => reserveProgramSlotInState(state, { id, nodeId, now: this.now() }))
  }

  /**
   * Release the pool slot after one program activity ends. A throw/crash leaves the slot reserved so ownership
   * recovery turns it into an unknown occupant instead of freeing it silently.
   * @param {string} id
   * @param {'consumed'|'released'|'unknown'} [outcome]
   */
  async settleProgramSlot(id, outcome = 'consumed') {
    return this.atomic(state => settleProgramSlotInState(state, { id, outcome, now: this.now() }))
  }

  /**
   * P0/AC-054: an operator inspected an unknown program slot (an external/program action whose outcome was unknown after
   * a restart) and records whether the action consumed its effect or never took effect. Only an unknown program slot
   * can be reconciled; a live reserved slot must settle normally and a settled slot needs no decision. Same
   * decisionRef replays; a second decision is refused. The decision original itself lives in the caller's record.
   * @param {{ id: string, outcome: 'consumed'|'released', decisionRef: string, actor?: any, reason: string,
   *   at?: string, expected?: any }} input
   */
  async reconcileProgramSlot({ id, outcome, decisionRef, actor, reason, at, expected } = /** @type {any} */ ({})) {
    const slotId = typeof id === 'string' ? id.trim() : ''
    if (!slotId) throw new WorkflowStoreError(400, 'slotId 不能为空')
    if (outcome !== 'consumed' && outcome !== 'released') {
      throw new WorkflowStoreError(400, '程序槽位核对结论只能是 consumed 或 released')
    }
    if (typeof decisionRef !== 'string' || !decisionRef.trim()) throw new WorkflowStoreError(400, '核对决定 id 不能为空')
    if (typeof reason !== 'string' || !reason.trim()) throw new WorkflowStoreError(400, '核对依据不能为空')
    if (!validWaiverActor(actor)) {
      throw new WorkflowStoreError(400, '核对操作者（actor）不能为空：须提供非空字符串或含非空字符串字段的对象')
    }
    const atValue = typeof at === 'string' && at.trim() ? at.trim() : this.now()
    return this.atomic(state => reconcileProgramSlotInState(state, {
      id: slotId, outcome, decisionRef, actor, reason, at: atValue, expected,
    }))
  }

  /**
   * Operator reconciliation of an unknown worker attempt reservation (unconfirmed exit). Same rules as the shared pure
   * constraint; the immutable decision original lives in the caller's record.
   * @param {{ id: string, outcome: 'consumed'|'released', decisionRef: string, actor?: any, reason: string,
   *   at?: string, now?: string, expected?: any }} input
   */
  async reconcileAttempt({ id, outcome, decisionRef, actor, reason, at, now, expected } = /** @type {any} */ ({})) {
    const slotId = typeof id === 'string' ? id.trim() : ''
    if (!slotId) throw new WorkflowStoreError(400, 'slotId 不能为空')
    if (outcome !== 'consumed' && outcome !== 'released') {
      throw new WorkflowStoreError(400, '运行预留核对结论只能是 consumed 或 released')
    }
    if (typeof decisionRef !== 'string' || !decisionRef.trim()) throw new WorkflowStoreError(400, '核对决定 id 不能为空')
    if (typeof reason !== 'string' || !reason.trim()) throw new WorkflowStoreError(400, '核对依据不能为空')
    if (reason.trim().length > 500) throw new WorkflowStoreError(400, '核对依据过长（最多 500 个字符）')
    if (!validWaiverActor(actor)) {
      throw new WorkflowStoreError(400, '核对操作者（actor）不能为空：须提供非空字符串或含非空字符串字段的对象')
    }
    const atValue = typeof at === 'string' && at.trim() ? at.trim()
      : typeof now === 'string' && now.trim() ? now.trim() : this.now()
    const hadHold = this.accountingHolds.has(slotId)
    try {
      return await this.atomic(state => {
        const result = reconcileAttemptInState(state, {
          id: slotId, outcome, decisionRef, actor, reason, at: atValue, expected,
        })
        if (!result.ok) throw new ReconcileRejected(result)
        // Only a successful settlement releases the accounting hold, in memory and in the persisted ledger.
        this.accountingHolds.delete(slotId)
        const budget = budgetOf(state)
        if (Array.isArray(budget.accountingHolds)) {
          budget.accountingHolds = budget.accountingHolds.filter(entry => entry !== slotId)
        }
        return result
      })
    } catch (error) {
      if (hadHold) this.accountingHolds.add(slotId)
      if (error instanceof ReconcileRejected) return error.result
      throw error
    }
  }

  /**
   * Charge the usage a worker actually reported. Only a positive, finite figure is recorded: a missing usage is
   * "unknown", never zero (AC-033/FR-SDLC-007).
   * @param {string} id @param {number} tokens
   */
  async recordAttemptTokens(id, tokens) {
    const amount = Number(tokens)
    if (!Number.isFinite(amount) || amount <= 0) return { ok: false, reason: 'unknown-usage' }
    try {
      return await this.atomic(state => {
        this.accountingHolds.delete(id)
        const budget = budgetOf(state)
        const reservation = (budget.reservations ?? []).find(entry => entry.id === id)
        if (reservation) reservation.tokens = Number(reservation.tokens ?? 0) + amount
        budget.tokens = Number(budget.tokens ?? 0) + amount
        return { ok: true, tokens: budget.tokens }
      })
    } catch (error) {
      this.accountingHolds.add(id)
      throw error
    }
  }

  /**
   * Settle and account for one worker attempt atomically. An unknown start keeps its slot; an absent usage report
   * stays distinct from a numeric total. Replaying settlement cannot charge a worker twice, and supplied
   * goal/ticket/node/run identities must agree with the reservation's stored bindings.
   * @param {string} id
   * @param {'consumed'|'released'|'unknown'} outcome
   * @param {number} [tokens]
   * @param {{ goalId?: string, nodeId?: string, ticketId?: string, runId?: string }} [identity]
   */
  async settleAttempt(id, outcome, tokens, identity = /** @type {any} */ ({})) {
    try {
      return await this.atomic(state => {
        this.accountingHolds.delete(id)
        return settleAttemptInState(state, { id, outcome, tokens,
          goalId: identity?.goalId ?? '', nodeId: identity?.nodeId ?? '',
          ticketId: identity?.ticketId ?? '', runId: identity?.runId ?? '', now: this.now() })
      })
    } catch (error) {
      this.accountingHolds.add(id)
      throw error
    }
  }

  /**
   * T04: move the ledger's own lifecycle (active → blocked/completed/stopped). The nodes and history stay; only the
   * reading changes, so a completed goal can still be inspected and a blocked one still shows why. `endpoint` names
   * the terminal the workflow actually reached; it is not the AC evaluation (`outcome`), which refreshWorkflow owns.
   * @param {'active'|'blocked'|'completed'|'stopped'} status
   * @param {{reason?:string, reasonI18n?:any, endpoint?:string}} [detail]
   */
  async setStatus(status, detail = {}) {
    return this.atomic(async state => {
      if (status === 'completed' || status === 'stopped') {
        let changes
        try { changes = await loadLedger(this.stateDir, this.goalId) }
        catch (error) {
          if (error?.code !== 'ENOENT') throw new WorkflowStoreError(409, '变更台账无法核对，不能写入终态')
        }
        if (!changes?.scope && state.nodes?.some(node=>node.outputs?.changeEvidence))
          throw new WorkflowStoreError(409, '临时操作缺少变更台账，不能写入终态')
        if (changes) {
          const settled = changes.goal === this.goalId && Array.isArray(changes.rows)
            && (!changes.scope || changes.phase === 'released')
            && changes.rows.every(row => row && ['unchanged', 'restored', 'retained', 'not-applied'].includes(row.state))
          if (!settled) throw new WorkflowStoreError(409, '变更台账尚有待恢复或待核实动作，不能写入终态')
        }
        let leases
        try { leases = await ownedResources(this.stateDir, this.goalId) }
        catch { throw new WorkflowStoreError(409, '资源租约无法核对，不能写入终态') }
        if (leases.length) {
          throw new WorkflowStoreError(409, '目标仍持有资源租约，不能写入终态')
        }
      }
      state.status = status
      if (detail.reason) state.blockedReason = String(detail.reason)
      else delete state.blockedReason
      if (detail.reasonI18n?.code) state.blockedReasonI18n = detail.reasonI18n
      else delete state.blockedReasonI18n
      if (detail.endpoint) state.endpoint = String(detail.endpoint)
      return state
    })
  }

  /** T04: show what the budget is doing without exposing reservations as editable state. */
  budgetSummary() {
    const budget = budgetOf(this.ensureLoaded())
    const reservations = budget.reservations ?? []
    const { tokens: _ignored, ...limits } = budget.limits ?? {}
    return {
      agentRuns: Number(budget.agentRuns ?? 0),
      tickets: Number(budget.tickets ?? 0),
      tokens: Number(budget.tokens ?? 0),
      ...tokenBudgetOf(budget, [...this.accountingHolds]),
      iterations: Number(budget.iterations ?? 0),
      stops: Number(budget.stops ?? 0),
      limits,
      reservations: reservations.map(entry => ({ ...entry })),
    }
  }

  recordPath(id) { return join(this.recordsDir, `${id}.json`) }

  /**
   * Append one immutable record. Writing the record first and the index second means a crash leaves an orphan the
   * index does not know about — `listRecords` still finds it, so nothing verified silently disappears.
   * @param {object} input
   */
  async appendRecord(input) {
    this.ensureLoaded()
    const record = normalizeRecord(input, this.now)
    return this._serial(async () => {
      await this.assertWritable()
      const file = this.recordPath(record.id)
      const digest = recordDigest(record)
      const persistIndex = async original => {
        const refs = this.state.recordRefs
        const index = refs.findIndex(ref => ref?.id === original.id)
        const previous = index < 0 ? {} : refs[index]
        const next = { ...previous }
        for (const key of ['id', 'kind', 'at', 'digest', 'decision', 'actor', 'target']) delete next[key]
        Object.assign(next, { id: original.id, kind: original.kind, at: original.at, digest: recordDigest(original),
          ...(original.decision ? { decision: original.decision } : {}),
          ...(original.actor ? { actor: original.actor } : {}), ...(original.target ? { target: original.target } : {}) })
        if (index >= 0 && canonicalJson(previous) === canonicalJson(next)) return
        const updatedAt = this.state.updatedAt
        this.state.recordRefs = index < 0 ? [...refs, next] : refs.map((ref, i) => i === index ? next : ref)
        this.state.updatedAt = this.now()
        try { await this.writeFenced() }
        catch (error) {
          this.state.recordRefs = refs
          this.state.updatedAt = updatedAt
          throw error
        }
      }
      const stored = await readFile(file, 'utf8').catch(error => {
        if (error && error.code === 'ENOENT') return undefined
        throw error
      })
      if (stored !== undefined) {
        let existing
        try { existing = JSON.parse(stored) } catch { throw new WorkflowStoreError(409, `记录 ${record.id} 已存在但无法解析`) }
        if (!readableRecord(existing, record.id, this.state.recordRefs)) throw new WorkflowStoreError(409, `记录 ${record.id} 原件与固定摘要或元数据不符`)
        if (recordDigest(existing) !== digest) throw new WorkflowStoreError(409, `记录 ${record.id} 已存在且内容不同`)
        await persistIndex(existing)
        return { record: existing, created: false }
      }
      if (this.state.recordRefs.some(ref => ref?.id === record.id)) {
        throw new WorkflowStoreError(409, `记录 ${record.id} 已有索引但原件缺失：请恢复原件，不能用重放补造`)
      }
      const tmp = join(this.recordsDir, `.${record.id}-${process.pid}-${Date.now()}-${randomBytes(6).toString('hex')}.json`)
      try {
        await writeFileDurable(tmp, `${JSON.stringify(record)}\n`, { mode: 0o600 })
        await renameDurable(tmp, file)
      } catch (error) {
        await rm(tmp, { force: true }).catch(() => {})
        throw error
      }
      await persistIndex(record)
      return { record, created: true }
    })
  }

  /**
   * Append a batch of immutable records atomically under the ledger lock. Any conflict or write failure leaves zero
   * new records visible and restores the index/state.
   * @param {object[]} inputs
   */
  async appendRecords(inputs) {
    this.ensureLoaded()
    const list = Array.isArray(inputs) ? inputs : []
    if (!list.length) return { records: [], created: 0 }
    const records = list.map(input => normalizeRecord(input, this.now))
    return this.exclusive(async () => {
      const byId = new Map()
      for (const record of records) {
        const digest = recordDigest(record)
        const previous = byId.get(record.id)
        if (previous) {
          if (recordDigest(previous) !== digest) {
            throw new WorkflowStoreError(409, `记录 ${record.id} 在本批中重复且内容不同`)
          }
          continue
        }
        const file = this.recordPath(record.id)
        let stored
        try { stored = await readFile(file, 'utf8') }
        catch (error) { if (!error || error.code !== 'ENOENT') throw error }
        if (stored !== undefined) {
          let existing
          try { existing = JSON.parse(stored) } catch { throw new WorkflowStoreError(409, `记录 ${record.id} 已存在但无法解析`) }
          if (!readableRecord(existing, record.id, this.state.recordRefs)) {
            throw new WorkflowStoreError(409, `记录 ${record.id} 原件与固定摘要或元数据不符`)
          }
          if (recordDigest(existing) !== digest) throw new WorkflowStoreError(409, `记录 ${record.id} 已存在且内容不同`)
          byId.set(record.id, { record: existing, created: false, persisted: true })
          continue
        }
        if (this.state.recordRefs.some(ref => ref?.id === record.id)) {
          throw new WorkflowStoreError(409, `记录 ${record.id} 已有索引但原件缺失：请恢复原件，不能用重放补造`)
        }
        byId.set(record.id, { record, created: true, persisted: false })
      }
      const pending = [...byId.values()].filter(entry => !entry.persisted)
      const temps = []
      const renamed = []
      try {
        for (const entry of pending) {
          const tmp = join(this.recordsDir, `.${entry.record.id}-${process.pid}-${Date.now()}-${randomBytes(6).toString('hex')}.json`)
          await writeFileDurable(tmp, `${JSON.stringify(entry.record)}\n`, { mode: 0o600 })
          temps.push({ tmp, file: this.recordPath(entry.record.id) })
        }
        for (const item of temps) {
          await renameDurable(item.tmp, item.file)
          renamed.push(item.file)
        }
        const current = this.state
        const rollback = captureRollback(current)
        try {
          let refs = current.recordRefs
          for (const entry of byId.values()) {
            const original = entry.record
            const index = refs.findIndex(ref => ref?.id === original.id)
            const previous = index < 0 ? {} : refs[index]
            const next = { ...previous }
            for (const key of ['id', 'kind', 'at', 'digest', 'decision', 'actor', 'target']) delete next[key]
            Object.assign(next, { id: original.id, kind: original.kind, at: original.at, digest: recordDigest(original),
              ...(original.decision ? { decision: original.decision } : {}),
              ...(original.actor ? { actor: original.actor } : {}), ...(original.target ? { target: original.target } : {}) })
            if (index < 0) refs = [...refs, next]
            else if (canonicalJson(previous) !== canonicalJson(next)) refs = refs.map((ref, i) => i === index ? next : ref)
          }
          current.recordRefs = refs
          current.updatedAt = this.now()
          await this.writeFenced()
        } catch (error) {
          this.state = current
          rollback()
          throw error
        }
      } catch (error) {
        await Promise.all(temps.map(item => rm(item.tmp, { force: true }).catch(() => {})))
        await Promise.all(renamed.map(file => rm(file, { force: true }).catch(() => {})))
        throw error
      }
      const created = [...byId.values()].filter(entry => entry.created).length
      return { records: records.map(record => byId.get(record.id).record), created }
    })
  }

  /**
   * Validate against the locked ledger state, then persist the immutable record original and the mutated index in one
   * serialized transaction. A failed validation leaves neither a new record file nor an index entry behind.
   * @param {object} input
   * @param {(state: any, record: any, created: boolean) => Promise<any>|any} validate
   */
  async commitRecord(input, validate) {
    this.ensureLoaded()
    const record = normalizeRecord(input, this.now)
    return this._serial(async () => {
      await this.assertWritable()
      const file = this.recordPath(record.id)
      const digest = recordDigest(record)
      let stored
      try { stored = await readFile(file, 'utf8') }
      catch (error) { if (!error || error.code !== 'ENOENT') throw error }
      let existing
      if (stored !== undefined) {
        try { existing = JSON.parse(stored) } catch { throw new WorkflowStoreError(409, `记录 ${record.id} 已存在但无法解析`) }
        if (!readableRecord(existing, record.id, this.state.recordRefs)) {
          throw new WorkflowStoreError(409, `记录 ${record.id} 原件与固定摘要或元数据不符`)
        }
        if (recordDigest(existing) !== digest) throw new WorkflowStoreError(409, `记录 ${record.id} 已存在且内容不同`)
      } else if (this.state.recordRefs.some(ref => ref?.id === record.id)) {
        throw new WorkflowStoreError(409, `记录 ${record.id} 已有索引但原件缺失：请恢复原件，不能用重放补造`)
      }
      const target = existing ?? record
      const current = this.state, rollback = captureRollback(current)
      let wroteFile = false
      try {
        const result = await validate(current, target, existing === undefined)
        if (existing === undefined) {
          const tmp = join(this.recordsDir, `.${record.id}-${process.pid}-${Date.now()}-${randomBytes(6).toString('hex')}.json`)
          try {
            await writeFileDurable(tmp, `${JSON.stringify(target)}\n`, { mode: 0o600 })
            await renameDurable(tmp, file)
            wroteFile = true
          } catch (error) {
            await rm(tmp, { force: true }).catch(() => {})
            throw error
          }
        }
        const refs = current.recordRefs
        const index = refs.findIndex(ref => ref?.id === target.id)
        const previous = index < 0 ? {} : refs[index]
        const next = { ...previous }
        for (const key of ['id', 'kind', 'at', 'digest', 'decision', 'actor', 'target']) delete next[key]
        Object.assign(next, { id: target.id, kind: target.kind, at: target.at, digest: recordDigest(target),
          ...(target.decision ? { decision: target.decision } : {}),
          ...(target.actor ? { actor: target.actor } : {}), ...(target.target ? { target: target.target } : {}) })
        if (index < 0) current.recordRefs = [...refs, next]
        else if (canonicalJson(previous) !== canonicalJson(next)) current.recordRefs = refs.map((ref, i) => i === index ? next : ref)
        current.updatedAt = this.now()
        await this.writeFenced()
        return { record: target, created: existing === undefined, result }
      } catch (error) {
        this.state = current
        rollback()
        if (wroteFile) await rm(file, { force: true }).catch(() => {})
        throw error
      }
    })
  }

  /** Read one record from disk; a missing file is `undefined`, an unparsable one is an error. */
  async getRecord(id) {
    try {
      const record = JSON.parse(await readFile(this.recordPath(String(id)), 'utf8'))
      if (!readableRecord(record, String(id), this.state?.recordRefs)) {
        throw new WorkflowStoreError(409, `记录 ${String(id)} 原件与固定摘要或元数据不符，待核对`)
      }
      return record
    } catch (error) {
      if (error && error.code === 'ENOENT') return undefined
      if (error instanceof WorkflowStoreError) throw error
      throw new WorkflowStoreError(409, `记录 ${String(id)} 无法解析`)
    }
  }

  /**
   * Every record, or one kind. The directory is the source of truth, so a record written before a crash is still
   * listed; files that cannot be parsed are returned as `unreadable` rather than dropped.
   */
  async listRecords(kind) {
    let names = []
    try { names = await readdir(this.recordsDir) } catch (error) {
      if (!error || error.code !== 'ENOENT') throw error
    }
    const records = []
    const unreadable = new Set()
    const refs = Array.isArray(this.state?.recordRefs) ? this.state.recordRefs : []
    const byId = new Map()
    for (const ref of refs) {
      if (typeof ref?.id !== 'string') continue
      byId.set(ref.id, [...(byId.get(ref.id) ?? []), ref])
    }
    const files = new Set(names.filter(entry => entry.endsWith('.json') && !entry.startsWith('.')))
    for (const ref of refs) {
      if (typeof ref?.id !== 'string' || (kind && ref.kind && ref.kind !== kind)) continue
      if (!files.has(`${ref.id}.json`)) unreadable.add(ref.id)
    }
    for (const name of files) {
      const id = name.slice(0, -5)
      const indexed = byId.get(id) ?? []
      if (kind && indexed.length && indexed.every(ref => ref.kind && ref.kind !== kind)) continue
      try {
        const record = JSON.parse(await readFile(join(this.recordsDir, name), 'utf8'))
        if (!readableRecord(record, id, indexed)) throw new Error('invalid record original')
        if (!kind || record.kind === kind) records.push(record)
      } catch { unreadable.add(id) }
    }
    records.sort((left, right) => String(left.at ?? '').localeCompare(String(right.at ?? ''))
      || String(left.id ?? '').localeCompare(String(right.id ?? '')))
    return { records, unreadable: [...unreadable].sort() }
  }

  async write() {
    this.ensureLoaded()
    const tmp = join(this.dir, `.state-${process.pid}-${Date.now()}-${randomBytes(6).toString('hex')}.json`)
    try {
      await writeFileDurable(tmp, `${JSON.stringify(this.state)}\n`, { mode: 0o600 })
      this.ensureLoaded()
      await renameDurable(tmp, this.file)
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => {})
      throw error
    }
  }
}

const WAITS_DETAIL_LIMIT = 200

/** New optional fields may take defaults; the ownership/index/usage fields present since schema 1 cannot disappear. */
export function workflowStructureProblem(state, { legacyShape = false } = {}) {
  const amount = value => (typeof value === 'number' || (typeof value === 'string' && value.trim() !== ''))
    && Number.isFinite(Number(value)) && Number(value) >= 0
  if (!Number.isInteger(state.revision) || state.revision < 1) return 'revision'
  if (!['active', 'waiting', 'blocked', 'completed', 'stopped'].includes(state.status)) return 'status'
  // Legacy runtime copies never carried the embedded ownership fence; their owner problem is judged at runtime lock level.
  if (!legacyShape && !Object.hasOwn(state, 'owner')) return 'owner'
  if (!Object.hasOwn(state, 'contract')) return 'contract'
  for (const key of ['nodes', 'recordRefs', 'findings', 'intentions', 'waits']) {
    if (state[key] === undefined) {
      if (['nodes', 'recordRefs', 'intentions'].includes(key)) return key
      continue
    }
    if (!Array.isArray(state[key]) || !state[key].every(isObject)) return key
    const identity = key === 'intentions' ? 'key' : key === 'waits' ? null : 'id'
    if (identity) {
      const ids = state[key].map(entry => entry[identity])
      if (ids.some(id => typeof id !== 'string' || !id.trim()) || new Set(ids).size !== ids.length) return key
    }
  }
  const contract = state.contract
  if (contract !== undefined && contract !== null) {
    if (!isObject(contract)) return 'contract'
    if (contract.acs !== undefined && (!Array.isArray(contract.acs)
      || !contract.acs.every(ac => isObject(ac) && typeof ac.id === 'string' && ac.id.trim()))) return 'contract.acs'
    if (Array.isArray(contract.acs) && new Set(contract.acs.map(ac => ac.id.toUpperCase())).size !== contract.acs.length) return 'contract.acs'
    if (contract.acIds !== undefined && (!Array.isArray(contract.acIds)
      || !contract.acIds.every(id => typeof id === 'string' && id.trim()))) return 'contract.acIds'
  }
  const owner = state.owner
  if (state.ownerGeneration !== undefined && (!Number.isSafeInteger(state.ownerGeneration) || state.ownerGeneration < 0)) return 'ownerGeneration'
  if (owner !== undefined && owner !== null && (!isObject(owner) || typeof owner.instanceId !== 'string' || !owner.instanceId.trim()
    || !Number.isInteger(owner.pid) || owner.pid <= 0
    || (owner.generation !== undefined && (!Number.isSafeInteger(owner.generation) || owner.generation < 0)))) return 'owner'
  if (state.waitTotals !== undefined && state.waitTotals !== null && (!isObject(state.waitTotals)
    || ['count', 'ms'].some(key => state.waitTotals[key] !== undefined && !amount(state.waitTotals[key])))) return 'waitTotals'
  const budget = state.budget
  if (!isObject(budget)) return 'budget'
  for (const key of ['iterations', 'agentRuns', 'tokens', 'stops', 'tickets']) {
    if (key !== 'tickets' && budget[key] === undefined) return `budget.${key}`
    if (budget[key] !== undefined && !amount(budget[key])) return `budget.${key}`
  }
  if (budget.roundRevision !== undefined && (!Number.isSafeInteger(budget.roundRevision) || budget.roundRevision < 0)) return 'budget.roundRevision'
  if (budget.roundAuthorization !== undefined && (!isObject(budget.roundAuthorization)
    || !Number.isInteger(budget.roundAuthorization.maxRounds) || budget.roundAuthorization.maxRounds < 1
    || budget.roundAuthorization.maxRounds > 20)) return 'budget.roundAuthorization'
  if (budget.roundAdjustmentPending !== undefined && (!isObject(budget.roundAdjustmentPending)
    || typeof budget.roundAdjustmentPending.requestId !== 'string' || !budget.roundAdjustmentPending.requestId
    || typeof budget.roundAdjustmentPending.recordId !== 'string' || !budget.roundAdjustmentPending.recordId)) return 'budget.roundAdjustmentPending'
  if (budget.limits !== undefined && (!isObject(budget.limits)
    || Object.values(budget.limits).some(value => value !== null && (typeof value !== 'number' || !amount(value))))) return 'budget.limits'
  if (budget.accountingHolds !== undefined && (!Array.isArray(budget.accountingHolds)
    || !budget.accountingHolds.every(id => typeof id === 'string' && id.trim()))) return 'budget.accountingHolds'
  if (budget.reservations !== undefined) {
    if (!Array.isArray(budget.reservations) || !budget.reservations.every(entry => isObject(entry)
      && typeof entry.id === 'string' && entry.id.trim() && ['reserved', 'released', 'consumed', 'unknown'].includes(entry.state)
      && (entry.tokens === undefined || amount(entry.tokens))
      && (entry.usageReported === undefined || typeof entry.usageReported === 'boolean')
      && (entry.usageWaiver === undefined || (isObject(entry.usageWaiver)
        && typeof entry.usageWaiver.decisionRef === 'string' && entry.usageWaiver.decisionRef.trim()
        && typeof entry.usageWaiver.reason === 'string' && entry.usageWaiver.reason.trim()
        && typeof entry.usageWaiver.at === 'string' && entry.usageWaiver.at.trim()
        && validWaiverActor(entry.usageWaiver.actor)
        && (entry.state === 'unknown' || (entry.state === 'consumed'
          && (entry.usageReported !== true || entry.reconciledFrom === 'unknown')))))
      && (entry.runReconciliation === undefined || validRunReconciliation(entry.runReconciliation, entry)))) {
      return 'budget.reservations'
    }
    const ids = budget.reservations.map(entry => entry.id)
    if (new Set(ids).size !== ids.length) return 'budget.reservations'
    if (ids.length && (budget.tokens === undefined || budget.agentRuns === undefined)) return 'budget.counters'
    if (budget.reservations.some(entry => entry.usageReported === true && entry.tokens === undefined)) return 'budget.reservations'
  }
  return ''
}

/**
 * AC-033/R06：追加一个等待区间。明细超过上限时，把最旧的一段折叠成 `carry` 记录而不是直接丢掉——`ms` 与 `count`
 * 的合计必须保持不变，窗口/冷启动统计才能长期累计。`waitTotals` 另行保存总额，供 `window=all` 直接读取。
 */
function appendWait(state, interval) {
  const list = [...(Array.isArray(state.waits) ? state.waits : []), interval]
  if (list.length > WAITS_DETAIL_LIMIT) {
    const overflow = list.slice(0, list.length - WAITS_DETAIL_LIMIT + 1)
    const ms = overflow.reduce((sum, entry) => sum + (Number.isFinite(Number(entry?.ms)) ? Number(entry.ms) : 0), 0)
    const count = overflow.reduce((sum, entry) =>
      sum + (Number.isFinite(Number(entry?.count)) && Number(entry.count) > 0 ? Number(entry.count) : 1), 0)
    const carry = { nodeId: 'history', status: 'carry', reason: '历史等待累计',
      from: overflow[0]?.from, to: overflow.at(-1)?.to, ms, count }
    state.waits = [carry, ...list.slice(overflow.length)]
  } else {
    state.waits = list
  }
  const totals = isObject(state.waitTotals) ? state.waitTotals : { count: 0, ms: 0 }
  totals.count = Number(totals.count ?? 0) + 1
  totals.ms = Number(totals.ms ?? 0) + Number(interval.ms ?? 0)
  state.waitTotals = totals
}

/** Bounded record: id/kind/at always present, every string clipped so one paste cannot bloat a record file. */
function normalizeRecord(input, now) {
  if (!isObject(input)) throw new WorkflowStoreError(400, '验证记录必须是对象')
  const id = typeof input.id === 'string' ? input.id.trim() : ''
  if (!/^[A-Za-z0-9._-]{1,80}$/.test(id)) throw new WorkflowStoreError(400, `记录 id 不合法：${id}`)
  const kind = typeof input.kind === 'string' ? input.kind.trim() : ''
  if (!/^[a-z][a-z0-9-]{1,40}$/.test(kind)) throw new WorkflowStoreError(400, `记录类型不合法：${kind}`)
  const normalized = {
    ...input,
    id,
    kind,
    at: typeof input.at === 'string' && input.at ? input.at : now(),
  }
  if (kind === 'evidence-request' && !validEvidenceRequest(normalized)) {
    throw new WorkflowStoreError(400, `补证请求记录不合法：${id}`)
  }
  return normalized
}

/** The directory can contain crash orphans; indexed originals must also match their fixed metadata and digest. */
function readableRecord(record, id, refs = []) {
  if (!isObject(record) || record.id !== id || !/^[A-Za-z0-9._-]{1,80}$/.test(id)
    || typeof record.kind !== 'string' || !/^[a-z][a-z0-9-]{1,40}$/.test(record.kind)
    || typeof record.at !== 'string' || !record.at.trim()) return false
  if (record.kind === 'evidence-request' && !validEvidenceRequest(record)) return false
  return (Array.isArray(refs) ? refs : []).filter(ref => ref?.id === id).every(ref =>
    (!ref.kind || ref.kind === record.kind) && (!ref.digest || ref.digest === recordDigest(record)))
}
