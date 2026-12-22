/** Controlled round-only adjustments. Journal -> both budgets -> immutable audit -> verified receipt.
 * Recovery patches only budget fields, never counters, contract, candidate, node attempts or ownership. */
import { createHash, randomBytes } from 'node:crypto'
import { readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { renameDurable, writeFileDurable } from './durable.js'
import { canonicalJson, recordDigest, roundCandidateOf, roundLimitsOf } from './workflow-store.js'

export const ROUND_JOURNAL = 'round-adjustment.json'
export const roundRecordId = requestId => `roundreq-${createHash('sha256').update(requestId).digest('hex').slice(0, 32)}`
export function roundError(code, message, notApplied = false) {
  return Object.assign(new Error(message), { httpStatus: 409, code, i18n: { code }, ...(notApplied ? { decisionNotApplied: true } : {}) })
}
const digestOf = value => createHash('sha256').update(canonicalJson(value)).digest('hex')
const rootSlice = goal => ({ maxRounds: goal.maxRounds, policyMaxRounds: goal.policy?.maxRounds ?? null,
  revision: goal.roundBudgetRevision ?? 0 })
const ledgerSlice = state => ({ limit: state.budget.limits.iterations ?? null, revision: state.budget.roundRevision ?? 0,
  authorization: state.budget.roundAuthorization ?? null })
const same = (a, b) => canonicalJson(a) === canonicalJson(b)

export function prepareRoundAdjustment({ goal, state, workflow, input, now, tickets = [] }) {
  const allowedFields = new Set(['maxRounds', 'reason', 'requestId', 'expectedRevision', 'expectedTarget',
    'expectedBudgetRevision', 'expectedBudgetSnapshot', 'actor', 'goalId', 'targetGoalId'])
  if (Object.keys(input).some(key => !allowedFields.has(key))) throw roundError('workflow.round-only', '工作流调额只接受轮次和审阅快照，不同时改范围、环境或工单配额', true)
  if (goal.state === 'done' || state.status === 'completed') throw roundError('workflow.round-goal-done', '目标已收口：不能修改这份轮次台账', true)
  if (!state.contract || state.status === 'blocked') throw roundError('workflow.round-ledger-unavailable', '轮次台账不可核对：先恢复原件', true)
  const maxRounds = typeof input.maxRounds === 'number' ? input.maxRounds
    : typeof input.maxRounds === 'string' && /^\d+$/.test(input.maxRounds.trim()) ? Number(input.maxRounds.trim()) : NaN
  const rounds = roundLimitsOf({ goal, state, workflow, tickets })
  if (!Number.isInteger(maxRounds) || maxRounds < 1 || maxRounds > Math.min(20, rounds.repoLimit ?? 20)) {
    throw roundError('workflow.round-invalid', '授权轮次必须为 1 到仓库限制之间的整数，且不超过 20', true)
  }
  const reason = typeof input.reason === 'string' ? input.reason.trim() : ''
  const requestId = typeof input.requestId === 'string' ? input.requestId.trim() : ''
  if (!reason || reason.length > 500) throw roundError('workflow.round-reason-required', '调额须填写 1 到 500 字的依据', true)
  if (!requestId || requestId.length > 160) throw roundError('workflow.round-request-required', '调额须使用稳定的 requestId（1 到 160 字）', true)
  if (!input.actor || !['peer', 'local-operator'].includes(input.actor.kind) || typeof input.actor.id !== 'string' || !input.actor.id.trim()) {
    throw roundError('workflow.round-actor-required', '调额须由可信操作者显式授权', true)
  }
  if (rounds.pending || !Number.isSafeInteger(rounds.revision) || !Number.isSafeInteger(input.expectedBudgetRevision)
    || input.expectedBudgetRevision !== rounds.revision || typeof input.expectedBudgetSnapshot !== 'string'
    || input.expectedBudgetSnapshot !== rounds.snapshot || !Number.isInteger(input.expectedRevision)
    || input.expectedRevision !== Number(state.contract.revision) || typeof input.expectedTarget !== 'string'
    || input.expectedTarget !== String(state.contract.target ?? '')) {
    throw roundError('workflow.round-snapshot-changed', '轮次、契约、候选或仓库限制已变：请重新核对后授权', true)
  }
  const revision = rounds.revision + 1
  if (!Number.isSafeInteger(revision)) throw roundError('workflow.round-snapshot-changed', '预算修订已耗尽：须人工核对', true)
  const recordId = roundRecordId(requestId)
  const rootBefore = rootSlice(goal), rootAfter = { maxRounds, policyMaxRounds: maxRounds, revision }
  const ledgerBefore = ledgerSlice(state), ledgerAfter = { limit: maxRounds, revision,
    authorization: { source: 'operator', maxRounds, revision, recordId } }
  const request = { maxRounds, reason, requestId, expectedRevision: input.expectedRevision, expectedTarget: input.expectedTarget,
    expectedBudgetRevision: input.expectedBudgetRevision, expectedBudgetSnapshot: input.expectedBudgetSnapshot }
  const record = { id: recordId, kind: 'decision', decision: 'round-adjustment', goalId: goal.id, requestId, request,
    previous: { authorized: rounds.authorized, effective: rounds.effective }, next: { authorized: maxRounds, effective: maxRounds },
    repoLimit: rounds.repoLimit, actor: { ...input.actor }, reason, at: now, budgetRevision: revision,
    contractRevision: Number(state.contract.revision), target: String(state.contract.target ?? ''),
    candidate: roundCandidateOf(state, tickets), commit: { rootBefore, rootAfter, ledgerBefore, ledgerAfter } }
  const journal = { version: 1, goalId: goal.id, requestId, record, recordDigest: recordDigest(record),
    rootBefore, rootAfter, ledgerBefore, ledgerAfter }
  return { ...journal, digest: digestOf(journal) }
}

export async function readRoundJournal(store) {
  let text
  try { text = await readFile(join(store.dir, ROUND_JOURNAL), 'utf8') }
  catch (error) { if (error?.code === 'ENOENT') return null; throw error }
  try {
    const journal = JSON.parse(text), { digest, ...content } = journal
    if (journal.version !== 1 || journal.goalId !== store.goalId || typeof journal.requestId !== 'string'
      || journal.record?.id !== roundRecordId(journal.requestId) || digest !== digestOf(content)
      || journal.recordDigest !== recordDigest(journal.record) || !same(journal.record.commit,
        { rootBefore: journal.rootBefore, rootAfter: journal.rootAfter, ledgerBefore: journal.ledgerBefore, ledgerAfter: journal.ledgerAfter })) throw new Error('journal binding mismatch')
    return journal
  } catch { throw roundError('workflow.round-adjustment-pending', '轮次事务日志损坏或绑定不符：保留现场，待人工核对') }
}

export async function writeRoundJournal(store, journal) {
  const file = join(store.dir, ROUND_JOURNAL)
  const temp = join(store.dir, `.round-adjustment-${randomBytes(8).toString('hex')}.json`)
  try { await writeFileDurable(temp, `${JSON.stringify(journal)}\n`, { mode: 0o600 }); await renameDurable(temp, file) }
  catch (error) { await rm(temp, { force: true }).catch(() => {}); throw error }
}

export function roundReceiptOf(record) {
  return { id: record.id, requestId: record.requestId, actor: record.actor, at: record.at,
    previous: record.previous, next: record.next, repoLimit: record.repoLimit, reason: record.reason,
    budgetRevision: record.budgetRevision, contractRevision: record.contractRevision, target: record.target }
}

/** Caller holds the workflow exclusive lock; root queue is taken only for a budget-only patch. */
export async function recoverRoundAdjustment({ goals, goal, store, workflow, tickets = [] }) {
  const journal = await readRoundJournal(store)
  const marker = store.ensureLoaded().budget.roundAdjustmentPending
  if (!journal && !marker) return null
  const state = store.ensureLoaded()
  let transaction = journal
  if (!transaction) {
    // Journal unlink succeeded, but clearing the hold failed. Only the intact indexed audit can prove completion.
    const record = await store.getRecord(marker.recordId)
    const ref = state.recordRefs.find(entry => entry.id === marker.recordId)
    if (!record || record.decision !== 'round-adjustment' || !ref || ref.digest !== recordDigest(record)
      || record.requestId !== marker.requestId || !record.commit) throw roundError('workflow.round-adjustment-pending', '轮次回执原件缺失或不符：不能清除事务占用')
    transaction = { ...record.commit, goalId: goal.id, requestId: record.requestId, record, digest: marker.digest }
  }
  const record = transaction.record
  const currentGoal = goals.get(goal.id)
  if (currentGoal.state === 'done' || state.status === 'completed' || record.goalId !== goal.id
    || record.contractRevision !== Number(state.contract?.revision) || record.target !== String(state.contract?.target ?? '')
    || !same(record.candidate, roundCandidateOf(state, tickets))
    || record.repoLimit !== roundLimitsOf({ goal: currentGoal, state, workflow, tickets }).repoLimit
    || (marker && (marker.requestId !== transaction.requestId || marker.digest !== transaction.digest))
    || ![transaction.rootBefore, transaction.rootAfter].some(value => same(rootSlice(currentGoal), value))
    || ![transaction.ledgerBefore, transaction.ledgerAfter].some(value => same(ledgerSlice(state), value))) {
    throw roundError('workflow.round-adjustment-pending', '跨台账预算处于第三态或授权绑定已变：保留历史与占用，待核对')
  }
  if (!journal && (!same(rootSlice(currentGoal), transaction.rootAfter) || !same(ledgerSlice(state), transaction.ledgerAfter))) {
    throw roundError('workflow.round-adjustment-pending', '轮次事务日志缺失：不能推造未完成的授权')
  }
  if (!marker) await store.atomic(next => {
    next.budget.roundAdjustmentPending = { requestId: transaction.requestId, recordId: record.id, digest: transaction.digest }
    next.roundRecoveryPending = true
  })
  await goals.atomic(next => {
    const live = next.goals.find(entry => entry.id === goal.id)
    if (!live || ![transaction.rootBefore, transaction.rootAfter].some(value => same(rootSlice(live), value))) {
      throw roundError('workflow.round-adjustment-pending', '目标预算在事务期间已变：不能覆盖')
    }
    if (same(rootSlice(live), transaction.rootAfter)) return false
    Object.assign(live, { maxRounds: transaction.rootAfter.maxRounds, roundBudgetRevision: transaction.rootAfter.revision,
      policy: { ...(live.policy ?? {}), maxRounds: transaction.rootAfter.policyMaxRounds } })
    return true
  }, { persistIf: changed => changed })
  await store.appendRecord(record)
  if (!same(ledgerSlice(store.ensureLoaded()), transaction.ledgerAfter)) await store.atomic(next => {
    next.budget.limits.iterations = transaction.ledgerAfter.limit
    next.budget.roundRevision = transaction.ledgerAfter.revision
    next.budget.roundAuthorization = transaction.ledgerAfter.authorization
  })
  const [rootDisk, ledgerDisk, original] = await Promise.all([
    readFile(goals.file, 'utf8').then(JSON.parse), readFile(store.file, 'utf8').then(JSON.parse), store.getRecord(record.id),
  ])
  if (!same(rootSlice(rootDisk.goals.find(entry => entry.id === goal.id) ?? {}), transaction.rootAfter)
    || !same(ledgerSlice(ledgerDisk), transaction.ledgerAfter) || !original || recordDigest(original) !== recordDigest(record)
    || !ledgerDisk.recordRefs.some(ref => ref.id === record.id && ref.digest === recordDigest(record))) {
    throw roundError('workflow.round-adjustment-pending', '轮次提交未能完整核对：不能报告成功')
  }
  if (journal) await rm(join(store.dir, ROUND_JOURNAL))
  await store.atomic(next => { delete next.budget.roundAdjustmentPending; delete next.roundRecoveryPending })
  return { record: original, receipt: roundReceiptOf(original) }
}
