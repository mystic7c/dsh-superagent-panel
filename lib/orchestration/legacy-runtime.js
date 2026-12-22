import { quotaFailure, quotaOutcome } from '../live/backend-quota.js'
/**
 * In-kernel legacy runtime for migrated Engine state.
 *
 * The snapshot under `legacy/state/` stays immutable evidence. On first mutating compat operation the kernel seeds a
 * private working copy under `legacy/runtime/state`, then owns every later write there in the old Engine's own JSON
 * shapes (live-state.json, goals.json, workflow/<goalId>/state.json). This module provides:
 * - the default legacy ticket executor (deterministic ticket written as `queued` into the working copy),
 * - explicit ticket result settlement from the old executor (status/report/candidate),
 * - the legacy workflow state machine advance using the pure `nextActionOf` planner (dispatch ready bot nodes, reconcile
 *   completed tickets, park human/program nodes, complete the ledger and goal when every node succeeded).
 */
import { createHash, randomUUID } from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import { lstat, mkdir, readFile, readdir, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { commandFailure } from './request.js'
import { LEGACY_RUNTIME_DIR } from './legacy.js'
import { readLegacyMigratedState } from './legacy-compat.js'
import { declaredEndpointOf, nextActionOf, nodeInputDigestOf, PROGRAM_POOL_ROLES, workflowAuthorityOf } from '../live/workflow.js'
import { bindAttemptInState, planIntentionInState, reserveAttemptInState, reserveProgramSlotInState,
  settleAttemptInState, settleProgramSlotInState, canonicalJson, recordDigest,
  reconcileProgramSlotInState, reconcileAttemptInState, usageSnapshotOf,
  awaitingExit, tokenOnlyWait, runExitUnconfirmed, runOwnershipProblem, runUsageTokensOf, settlementOutcomeOfTicket,
  ticketConfirmedNotStarted, runReconcilePendingOf, retryEligibilityOf, roundLimitsOf, workflowStructureProblem } from '../live/workflow-store.js'
import { prepareRoundAdjustment, recoverRoundAdjustment, readRoundJournal, writeRoundJournal, roundRecordId,
  roundReceiptOf, roundError } from '../live/goal-rounds.js'
import { guardDecision } from '../live/decision-request.js'
import { mergeRunLedgers } from '../live/operations.js'
import { configRepos } from '../live/repos.js'
import { reworkPatch } from '../live/workflow-run.js'
import { renameDurable, writeFileDurable } from '../live/durable.js'
import { serial } from '../util.js'
import { loadLiveConfig } from '../live/config.js'
import { appendActivity } from '../live/activities.js'
import { recordId } from '../live/state.js'
import { findingSnapshotOf } from '../live/findings.js'
import { deploymentBindingFields, evaluateAcs, validateException, validateVerification } from '../live/verification.js'
import { acceptanceSnapshotOf } from '../live/acceptance-snapshot.js'
import { deploymentBindingOf } from '../live/deployment.js'
import { CoordinationStore } from '../live/coordination.js'
import { collaborationHandoffForNode } from '../live/collab-handoff.js'
import { normalizeAutomation, describeAutomation } from '../live/schedule.js'
import { ACCEPTANCE_INTENTS, legacyGoalTick, promoteQueuedLegacyGoals, recomputeLegacyGoalConditions } from './legacy-goals.js'
import { appendLegacyRecord, indexLegacyRecord, indexLegacyRecordBatch, legacyHashOf, legacyRecordBatchEntry,
  legacyRecordBatchOf, legacyRecordRefMatches, listLegacyRecords, readLegacyRecord,
  writeLegacyRecordOriginal } from './legacy-records.js'
import { evaluateLegacyVerification, legacyEvidenceAvailableOf, runLegacyProgramNode } from './legacy-program.js'

export const LEGACY_RUNTIME_SCHEMA = 'kernel-legacy-runtime.v1'
export const LEGACY_WORKFLOW_TICKET_SCHEMA = 'kernel-legacy-workflow-ticket.v1'

const SUCCESS_TICKET_STATUSES = new Set(['succeeded', 'closed', 'merged', 'deployed', 'pushed', 'accepted', 'dismissed'])
const FAILURE_TICKET_STATUSES = new Set(['failed', 'gate-blocked', 'interrupted', 'stopped', 'errored', 'deploy-failed',
  'merge-blocked'])
const LEGACY_TICKET_STATUSES = new Set(['queued', 'preparing', 'running', 'working', 'awaiting-answer', 'ready', 'pushed',
  'ci-pending', 'workflow-held', 'dry-run', ...SUCCESS_TICKET_STATUSES, ...FAILURE_TICKET_STATUSES])
const TERMINAL_TICKET_STATUSES = new Set([...SUCCESS_TICKET_STATUSES, ...FAILURE_TICKET_STATUSES])
const MAX_SETTLE_REPORT = 50_000

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const textOf = value => (typeof value === 'string' ? value.trim() : '')
const sha256 = value => createHash('sha256').update(value).digest('hex')
const BUSY_LEGACY_TICKET_STATUSES = new Set(['queued', 'preparing', 'running', 'working', 'awaiting-answer'])
const TERMINAL_SUCCESS_TICKET_STATUSES = new Set(['succeeded', 'closed', 'merged', 'deployed', 'pushed', 'accepted', 'dismissed'])
const PUBLISHABLE_LEGACY_TICKET_STATUSES = new Set(['ready', 'failed', 'pushed', 'ci-failed', 'deploy-failed', 'closed'])
const RESUMABLE_RUN_STATUSES = new Set(['interrupted', 'stopped'])

const heldRuntimeLocks = new AsyncLocalStorage()
const runtimeLockQueues = new Map()
/** Serialize every mutation of one kernel runtime working copy; reentrant within the same async call chain. */
function withRuntimeLock(store, task) {
  const key = String(store?.root ?? 'legacy-runtime')
  const held = heldRuntimeLocks.getStore()
  if (held?.has(key)) return task()
  let queue = runtimeLockQueues.get(key)
  if (!queue) {
    queue = serial()
    runtimeLockQueues.set(key, queue)
  }
  return queue(() => {
    const next = new Set(held ?? [])
    next.add(key)
    return heldRuntimeLocks.run(next, task)
  })
}

export function ensureLegacyRuntime(options = {}) {
  return withRuntimeLock(options?.store, () => ensureLegacyRuntimeLocked(options))
}
export function executeLegacyTicket(options = {}) {
  return withRuntimeLock(options?.store, () => executeLegacyTicketLocked(options))
}
export function settleLegacyTicket(options = {}) {
  return withRuntimeLock(options?.store, () => settleLegacyTicketLocked(options))
}
export function acceptLegacyTicket(options = {}) {
  return withRuntimeLock(options?.store, () => acceptLegacyTicketLocked(options))
}
export function dismissLegacyTicket(options = {}) {
  return withRuntimeLock(options?.store, () => dismissLegacyTicketLocked(options))
}
export function stopLegacyTicket(options = {}) {
  return withRuntimeLock(options?.store, () => stopLegacyTicketLocked(options))
}
export function legacyTicketWrite(options = {}) {
  return withRuntimeLock(options?.store, () => legacyTicketWriteLocked(options))
}
export function setLegacyTicketAutomation(options = {}) {
  return withRuntimeLock(options?.store, () => setLegacyTicketAutomationLocked(options))
}
export function legacyGoalAction(options = {}) {
  return withRuntimeLock(options?.store, () => legacyGoalActionLocked(options))
}
export function advanceLegacyRuntime(options = {}) {
  return withRuntimeLock(options?.store, () => advanceLegacyRuntimeLocked(options))
}
export function reconcileLegacyHandoff(options = {}) {
  return withRuntimeLock(options?.store, () => reconcileLegacyHandoffLocked(options))
}

function runtimeDir(store) { return join(store.root, ...LEGACY_RUNTIME_DIR.split('/')) }
function runtimeStateDir(store) { return join(runtimeDir(store), 'state') }
function runtimeMarkerPath(store) { return join(runtimeDir(store), 'runtime.json') }

function assertPrivateDirInfo(info, label) {
  const own = typeof process.getuid !== 'function' || info.uid === process.getuid()
  if (!info.isDirectory() || info.isSymbolicLink() || (info.mode & 0o077) || !own) {
    throw commandFailure('KERNEL_FILE_UNSAFE', `${label}须为当前用户私有的普通目录`, 503)
  }
}

function refreshHandoffLedger(ledger, ticketsById) {
  let changed = false
  const frozenReservationNodeIds = new Set()
  let frozenReservations = 0
  for (const reservation of Array.isArray(ledger.budget?.reservations) ? ledger.budget.reservations : []) {
    if (!isObject(reservation) || reservation.state !== 'unknown') continue
    if (!isObject(reservation.handoff) && reservation.unknownReason !== 'workflow.handoff-unknown') continue
    frozenReservations += 1
    if (typeof reservation.nodeId === 'string') frozenReservationNodeIds.add(reservation.nodeId)
  }
  const frozenTicketIds = new Set()
  let frozenTickets = 0
  const boundTicketIds = new Set((Array.isArray(ledger.nodes) ? ledger.nodes : [])
    .filter(node => isObject(node) && typeof node.ticketId === 'string').map(node => node.ticketId))
  for (const ticket of Object.values(ticketsById)) {
    if (!isObject(ticket) || ticket.status !== 'unknown' || !isObject(ticket.handoff) || ticket.handoff.type !== 'ticket') continue
    const belongs = boundTicketIds.has(String(ticket.id))
      || (ledger.goalId !== undefined && (ticket.goalId === ledger.goalId || ticket.workflow?.goalId === ledger.goalId))
    if (belongs) {
      frozenTickets += 1
      frozenTicketIds.add(String(ticket.id))
    }
  }
  for (const node of Array.isArray(ledger.nodes) ? ledger.nodes : []) {
    if (!isObject(node) || node.handoffUnknown !== true) continue
    const ticketFrozen = node.ticketId && frozenTicketIds.has(String(node.ticketId))
    if (ticketFrozen || frozenReservationNodeIds.has(node.id)) continue
    delete node.handoffUnknown
    changed = true
  }
  if (frozenReservations === 0 && frozenTickets === 0) {
    const hadHandoff = isObject(ledger.handoff) || ledger.reasonI18n?.code === 'workflow.handoff-unknown'
    if (hadHandoff) {
      if (isObject(ledger.handoff)) { delete ledger.handoff; changed = true }
      if (ledger.status === 'waiting') { ledger.status = 'active'; changed = true }
      if (ledger.reasonI18n?.code === 'workflow.handoff-unknown') {
        delete ledger.reasonI18n
        delete ledger.reason
        changed = true
      }
    }
  }
  return changed
}

async function refreshHandoffLedgers(store, liveDoc) {
  const ticketsById = isObject(liveDoc?.tickets) ? liveDoc.tickets : {}
  let entries
  try { entries = await readdir(join(runtimeStateDir(store), 'workflow'), { withFileTypes: true }) }
  catch (error) { if (error?.code === 'ENOENT') return false; throw error }
  let changed = false
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const rel = `workflow/${entry.name}/state.json`
    const ledger = await readRuntimeJson(store, rel)
    if (!isObject(ledger)) continue
    if (refreshHandoffLedger(ledger, ticketsById)) {
      await writeRuntimeJson(store, rel, ledger)
      changed = true
    }
  }
  return changed
}

const HANDOFF_RECONCILE_KEYS = new Set(['itemId', 'outcome', 'actor', 'reason', 'requestId', 'report'])
const HANDOFF_OUTCOMES = {
  ticket: new Set(['succeeded', 'failed', 'cancelled', 'merged', 'deployed', 'workflow-held']),
  reservation: new Set(['consumed', 'released']),
  wakeup: new Set(['done', 'cancelled']),
  'instance-run': new Set(['succeeded', 'failed', 'cancelled']),
}

function handoffTypeOf(itemId) {
  if (/^ticket:.+/.test(itemId)) return 'ticket'
  if (/^coordination:[^:]+:reservation:.+/.test(itemId) || /^workflow:[^:]+:reservation:.+/.test(itemId)) return 'reservation'
  if (/^coordination:[^:]+:wakeup:.+/.test(itemId)) return 'wakeup'
  if (/^roles:[^:]+:run:.+/.test(itemId)) return 'instance-run'
  return undefined
}

/**
 * Explicit operator reconciliation of one frozen handoff item. Evidence and actor are required, the decision is
 * recorded with a requestId, replaying the same request is idempotent and conflicting decisions are refused.
 * @param {{ store?: any, input?: any }} options
 */
async function reconcileLegacyHandoffLocked(options = {}) {
  const { store, input } = options
  if (!store || typeof store.transaction !== 'function') {
    throw commandFailure('KERNEL_OPTIONS_INVALID', '缺少已打开的内核存储', 422)
  }
  const invalid = message => commandFailure('KERNEL_LEGACY_HANDOFF_INVALID', message, 400)
  if (!isObject(input)) throw invalid('接管核对输入必须是 JSON 对象')
  for (const key of Object.keys(input)) if (!HANDOFF_RECONCILE_KEYS.has(key)) throw invalid(`接管核对含未知字段：${key}`)
  const requestId = textOf(input.requestId)
  const itemId = textOf(input.itemId)
  const outcome = textOf(input.outcome)
  const actor = textOf(input.actor)
  const reason = textOf(input.reason)
  if (!requestId || requestId.length > 120 || !/^[A-Za-z0-9][A-Za-z0-9._:-]{1,119}$/.test(requestId)) {
    throw invalid('接管核对缺少合法的 requestId')
  }
  if (!itemId) throw invalid('接管核对缺少 itemId')
  if (!actor || actor.length > 120) throw invalid('接管核对必须提供操作者 actor')
  if (!reason) throw invalid('接管核对必须写明依据 reason')
  if (reason.length > 500) throw invalid('接管核对依据过长（最多 500 个字符）')
  const report = input.report === undefined ? undefined : input.report
  if (report !== undefined && typeof report !== 'string') throw invalid('report 必须是字符串')
  const type = handoffTypeOf(itemId)
  await ensureLegacyRuntime({ store })
  if (!type) throw commandFailure('KERNEL_LEGACY_HANDOFF_UNKNOWN', `未知的接管项：${itemId}`, 404)
  const records = await readRuntimeJson(store, 'handoff-reconciliations.json') ?? { schemaVersion: 1, byRequest: {}, byItem: {} }
  if (!isObject(records.byRequest)) records.byRequest = {}
  if (!isObject(records.byItem)) records.byItem = {}
  const existing = records.byRequest[requestId]
  if (isObject(existing)) {
    const same = existing.itemId === itemId && existing.outcome === outcome && existing.actor === actor
      && existing.reason === reason && (existing.report ?? undefined) === (report ?? undefined)
    if (same) {
      return { ok: true, unchanged: true, type: existing.type, itemId, outcome, decisionRef: requestId,
        reconciledAt: existing.at }
    }
    throw commandFailure('KERNEL_LEGACY_HANDOFF_CONFLICT', `接管核对请求 ${requestId} 的内容与已记录决定不一致`, 409)
  }
  if (typeof records.byItem[itemId] === 'string' && records.byItem[itemId] !== requestId) {
    throw commandFailure('KERNEL_LEGACY_HANDOFF_CONFLICT',
      `接管项 ${itemId} 已按请求 ${records.byItem[itemId]} 核对，不能重复决定`, 409)
  }
  if (!HANDOFF_OUTCOMES[type].has(outcome)) {
    throw invalid(`${type} 的核对结论只能是 ${[...HANDOFF_OUTCOMES[type]].join('/')}`)
  }
  const at = new Date().toISOString()
  const conflict = message => commandFailure('KERNEL_LEGACY_HANDOFF_CONFLICT', message, 409)
  const unknown = () => commandFailure('KERNEL_LEGACY_HANDOFF_UNKNOWN', `未知或未冻结的接管项：${itemId}`, 404)
  let liveDoc
  if (type === 'ticket') {
    liveDoc = await readRuntimeJson(store, 'live-state.json')
    const ticketId = itemId.slice('ticket:'.length)
    const ticket = isObject(liveDoc?.tickets) ? liveDoc.tickets[ticketId] : undefined
    if (!isObject(ticket) || ticket.handoff?.itemId !== itemId) throw unknown()
    const settledOutcome = { status: outcome, ...(report !== undefined ? { report } : {}) }
    try {
      await settleLegacyTicketLocked({ store, ticketId, outcome: settledOutcome })
    } catch (error) {
      if (error?.code === 'KERNEL_LEGACY_TICKET_CONFLICT') throw conflict(error.message)
      if (error?.code === 'KERNEL_LEGACY_TICKET_INVALID') throw invalid(error.message)
      throw error
    }
    liveDoc = await readRuntimeJson(store, 'live-state.json')
    await refreshHandoffLedgers(store, liveDoc)
  } else if (type === 'reservation' && itemId.startsWith('coordination:')) {
    const coordination = await readRuntimeJson(store, 'coordination.json')
    const match = /^coordination:([^:]+):reservation:(.+)$/.exec(itemId)
    const collab = isObject(coordination) && Array.isArray(coordination.collaborations)
      ? coordination.collaborations.find(entry => isObject(entry) && entry.id === match[1]) : undefined
    const reservation = Array.isArray(collab?.budget?.reservations)
      ? collab.budget.reservations.find(entry => isObject(entry) && entry.id === match[2]) : undefined
    if (!isObject(reservation) || reservation.handoff?.itemId !== itemId || reservation.state !== 'unknown') throw unknown()
    Object.assign(reservation, {
      state: outcome, settledAt: at, reconciledFrom: 'unknown',
      handoffReconciliation: { requestId, outcome, actor, at, reason },
    })
    if (outcome === 'released' && isObject(collab.budget)) {
      const used = Number(collab.budget.usedRuns)
      if (Number.isFinite(used)) collab.budget.usedRuns = Math.max(0, used - 1)
    }
    delete reservation.handoff
    delete reservation.unknownReason
    await writeRuntimeJson(store, 'coordination.json', coordination)
  } else if (type === 'wakeup') {
    const coordination = await readRuntimeJson(store, 'coordination.json')
    const match = /^coordination:([^:]+):wakeup:(.+)$/.exec(itemId)
    const wakeups = isObject(coordination) && Array.isArray(coordination.wakeups) ? coordination.wakeups : []
    const wakeup = wakeups.find(entry => isObject(entry) && entry.id === match[2]
      && (entry.collaborationId === undefined || entry.collaborationId === match[1]))
    if (!isObject(wakeup) || wakeup.handoff?.itemId !== itemId || wakeup.status !== 'unknown') throw unknown()
    Object.assign(wakeup, {
      status: outcome, finishedAt: at, finishedBy: actor, note: reason,
      handoffReconciliation: { requestId, outcome, actor, at, reason },
    })
    if (outcome === 'done' && Array.isArray(coordination.events)) {
      for (const event of coordination.events) {
        if (isObject(event) && event.wakeupId === wakeup.id && event.status !== 'done') {
          event.status = 'done'
          event.at = at
        }
      }
    }
    delete wakeup.handoff
    delete wakeup.unknownReason
    await writeRuntimeJson(store, 'coordination.json', coordination)
  } else if (type === 'instance-run') {
    const roles = await readRuntimeJson(store, 'roles.json')
    const match = /^roles:([^:]+):run:(.+)$/.exec(itemId)
    const instance = isObject(roles) && Array.isArray(roles.instances)
      ? roles.instances.find(entry => isObject(entry) && entry.id === match[1]) : undefined
    const run = Array.isArray(instance?.runs)
      ? instance.runs.find(entry => isObject(entry) && entry.id === match[2]) : undefined
    if (!isObject(run) || run.handoff?.itemId !== itemId || run.status !== 'unknown') throw unknown()
    const mappedOutcome = outcome === 'succeeded' ? 'success' : outcome === 'failed' ? 'failure' : 'cancelled'
    Object.assign(run, {
      status: outcome, outcome: mappedOutcome, endedAt: at,
      handoffReconciliation: { requestId, outcome, actor, at, reason },
    })
    delete run.handoff
    delete run.unknownReason
    await writeRuntimeJson(store, 'roles.json', roles)
  } else if (type === 'reservation') {
    const match = /^workflow:([^:]+):reservation:(.+)$/.exec(itemId)
    const rel = `workflow/${match[1]}/state.json`
    const ledger = await readRuntimeJson(store, rel)
    const reservations = Array.isArray(ledger?.budget?.reservations) ? ledger.budget.reservations : []
    const reservation = reservations.find(entry => isObject(entry) && entry.id === match[2])
    if (!isObject(reservation) || reservation.handoff?.itemId !== itemId || reservation.state !== 'unknown') throw unknown()
    const slotOutcome = outcome === 'consumed' ? 'consumed' : 'released'
    const applied = reservation.kind === 'program'
      ? reconcileProgramSlotInState(ledger, { id: reservation.id, outcome: slotOutcome, decisionRef: requestId, actor, reason, at })
      : reconcileAttemptInState(ledger, { id: reservation.id, outcome: slotOutcome, decisionRef: requestId, actor, reason, at })
    if (!applied?.ok) {
      if (['already-reconciled', 'changed', 'not-unknown', 'reserved'].includes(applied?.reason)) {
        throw conflict(String(applied?.detail ?? `工作流预留 ${reservation.id} 无法核对：${applied?.reason ?? '冲突'}`))
      }
      throw invalid(String(applied?.detail ?? `工作流预留核对输入不合法：${applied?.reason ?? 'invalid'}`))
    }
    delete reservation.handoff
    delete reservation.unknownReason
    const node = (Array.isArray(ledger.nodes) ? ledger.nodes : []).find(entry => isObject(entry) && entry.id === reservation.nodeId)
    if (node && node.handoffUnknown === true && node.status === 'waiting-external'
      && node.lastError?.reasonI18n?.code === 'workflow.handoff-unknown') {
      const otherFrozenReservation = reservations.some(entry => isObject(entry) && entry !== reservation
        && isObject(entry.handoff)
        && (entry.nodeId === node.id || entry.taskId === node.id))
      let ticketFrozen = false
      if (node.ticketId) {
        const liveState = await readRuntimeJson(store, 'live-state.json')
        const boundTicket = isObject(liveState?.tickets) ? liveState.tickets[String(node.ticketId)] : undefined
        ticketFrozen = isObject(boundTicket?.handoff)
      }
      if (!otherFrozenReservation && !ticketFrozen) {
        Object.assign(node, { status: 'pending', retry: false, lastError: null, updatedAt: at })
        delete node.handoffUnknown
      }
    }
    ledger.updatedAt = at
    await writeRuntimeJson(store, rel, ledger)
    liveDoc = await readRuntimeJson(store, 'live-state.json')
    await refreshHandoffLedgers(store, liveDoc)
  }
  records.byRequest[requestId] = { itemId, type, outcome, actor, reason, at,
    ...(report !== undefined ? { report } : {}) }
  records.byItem[itemId] = requestId
  await writeRuntimeJson(store, 'handoff-reconciliations.json', records)
  return { ok: true, unchanged: false, type, itemId, outcome, decisionRef: requestId, reconciledAt: at }
}

async function existingPrivateDir(path, label) {
  const info = await lstat(path).catch(error => { if (error?.code === 'ENOENT') return undefined; throw error })
  if (info) assertPrivateDirInfo(info, label)
  return Boolean(info)
}

async function ensurePrivateDir(path, label) {
  await mkdir(path, { recursive: true, mode: 0o700 })
  assertPrivateDirInfo(await lstat(path), label)
}

async function writePrivateJson(path, value) {
  await ensurePrivateDir(dirname(path), '旧领域运行副本目录')
  const temp = `${path}.tmp-${process.pid}-${randomUUID()}`
  try {
    await writeFileDurable(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
    await renameDurable(temp, path)
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {})
    throw error
  }
}

async function readRuntimeJson(store, rel) {
  const path = join(runtimeStateDir(store), ...rel.split('/'))
  let text
  try { text = await readFile(path, 'utf8') }
  catch (error) {
    if (error?.code === 'ENOENT') return undefined
    throw commandFailure('KERNEL_LEGACY_RUNTIME_CORRUPT', `旧领域运行副本文件不可读：${rel}`, 503)
  }
  try { return JSON.parse(text) }
  catch { throw commandFailure('KERNEL_LEGACY_RUNTIME_CORRUPT', `旧领域运行副本文件不可解析：${rel}`, 503) }
}

async function listRelativeFiles(root, rel = '', out = []) {
  const entries = await readdir(join(root, ...rel.split('/').filter(Boolean)), { withFileTypes: true })
  for (const entry of entries) {
    const child = rel ? `${rel}/${entry.name}` : entry.name
    if (entry.isDirectory()) await listRelativeFiles(root, child, out)
    else if (entry.isFile()) out.push(child)
    else return null
  }
  return out
}

async function sameRuntimeTree(left, right) {
  const leftFiles = await listRelativeFiles(left).catch(() => null)
  const rightFiles = await listRelativeFiles(right).catch(() => null)
  if (!leftFiles || !rightFiles || leftFiles.length !== rightFiles.length) return false
  for (const file of leftFiles) {
    if (!rightFiles.includes(file)) return false
    const [a, b] = await Promise.all([
      readFile(join(left, ...file.split('/'))),
      readFile(join(right, ...file.split('/'))),
    ])
    if (!a.equals(b)) return false
  }
  return true
}

function writeRuntimeJson(store, rel, value) {
  return writePrivateJson(join(runtimeStateDir(store), ...rel.split('/')), value)
}

/**
 * Seed the kernel-owned working copy from the verified snapshot once. The snapshot is never written; the marker
 * records which snapshot digest the working copy started from.
 * @param {{ store?: any }} options
 */
async function ensureLegacyRuntimeLocked(options = {}) {
  const { store } = options
  if (!store || typeof store.transaction !== 'function') {
    throw commandFailure('KERNEL_OPTIONS_INVALID', '缺少已打开的内核存储', 422)
  }
  const snapshot = await readLegacyMigratedState({ store, source: 'snapshot' })
  const root = runtimeDir(store)
  const stateDir = runtimeStateDir(store)
  const rootInfo = await lstat(root).catch(error => { if (error?.code === 'ENOENT') return undefined; throw error })
  if (rootInfo) assertPrivateDirInfo(rootInfo, '旧领域运行目录')
  let existingSeedWithoutMarker = false
  if (await existingPrivateDir(stateDir, '旧领域运行副本')) {
    const markerText = await readFile(runtimeMarkerPath(store), 'utf8').catch(() => undefined)
    if (markerText !== undefined) {
      let marker
      try { marker = JSON.parse(markerText) }
      catch { throw commandFailure('KERNEL_LEGACY_RUNTIME_CORRUPT', '旧领域运行副本标记不是有效 JSON', 503) }
      if (!isObject(marker) || marker.schema !== LEGACY_RUNTIME_SCHEMA
        || marker.snapshotDigest !== snapshot.migration.snapshotDigest
        || marker.handoffDigest !== snapshot.manifest?.handoff?.digest) {
        throw commandFailure('KERNEL_LEGACY_RUNTIME_CORRUPT', '旧领域运行副本来源与迁移记录不一致', 503)
      }
      return { created: false, stateDir, snapshotDigest: snapshot.migration.snapshotDigest }
    }
    // A handoff runtime without its marker is an interrupted first seed only while it still equals the frozen seed.
    if (!snapshot.manifest?.handoff) return { created: false, stateDir, snapshotDigest: snapshot.migration.snapshotDigest }
    existingSeedWithoutMarker = true
  }
  await ensurePrivateDir(root, '旧领域运行目录')
  for (const name of await readdir(root).catch(() => [])) {
    if (name.startsWith('.state.partial-')) await rm(join(root, name), { recursive: true, force: true }).catch(() => {})
  }
  const partial = join(root, `.state.partial-${process.pid}-${randomUUID()}`)
  try {
    await ensurePrivateDir(partial, '旧领域运行副本临时目录')
    const entries = Array.isArray(snapshot.manifest?.entries) ? snapshot.manifest.entries : []
    for (const entry of entries) {
      if (!isObject(entry) || typeof entry.path !== 'string') continue
      const content = await readFile(join(store.root, 'legacy', 'state', ...entry.path.split('/')))
      if (content.length !== Number(entry.bytes) || `sha256:${sha256(content)}` !== entry.sha256) {
        throw commandFailure('KERNEL_MIGRATION_CORRUPT', `迁移快照在装配运行副本时发生变化：${entry.path}`, 503)
      }
      const target = join(partial, ...entry.path.split('/'))
      await ensurePrivateDir(dirname(target), '旧领域运行副本目录')
      await writeFileDurable(target, content, { mode: 0o600 })
    }
    if (isObject(snapshot.manifest?.handoff) && Array.isArray(snapshot.manifest.handoff.items)) {
      await freezeHandoffRuntime(partial, snapshot.manifest.handoff)
    }
    if (existingSeedWithoutMarker) {
      if (!(await sameRuntimeTree(partial, stateDir))) {
        throw commandFailure('KERNEL_LEGACY_RUNTIME_CORRUPT',
          '旧领域运行副本缺少标记且已含运行事实，拒绝丢弃并重新装配', 503)
      }
      await rm(stateDir, { recursive: true, force: true })
    }
    await renameDurable(partial, stateDir)
  } catch (error) {
    await rm(partial, { recursive: true, force: true }).catch(() => {})
    throw error
  }
  await writePrivateJson(runtimeMarkerPath(store), {
    schema: LEGACY_RUNTIME_SCHEMA, snapshotDigest: snapshot.migration.snapshotDigest,
    migrationId: snapshot.migration.migrationId, seededAt: new Date().toISOString(),
    ...(isObject(snapshot.manifest?.handoff) ? {
      handoffDigest: snapshot.manifest.handoff.digest,
      handoffFrozen: Number(snapshot.manifest.handoff.items?.length ?? 0),
    } : {}),
  })
  return { created: true, stateDir, snapshotDigest: snapshot.migration.snapshotDigest }
}

const HANDOFF_TERMINAL_NODES = new Set(['succeeded', 'failed', 'skipped', 'cancelled', 'done'])

/**
 * Freeze migrated in-flight facts into unknown occupancy in the private runtime copy. Nothing is released,
 * replayed or marked succeeded; every item keeps its original share/budget.
 */
async function freezeHandoffRuntime(stateDir, handoff) {
  const items = handoff.items.filter(isObject)
  const stat = async rel => {
    const path = join(stateDir, ...rel.split('/'))
    const content = await readFile(path, 'utf8').catch(error => { if (error?.code === 'ENOENT') return undefined; throw error })
    if (content === undefined) return undefined
    let value
    try { value = JSON.parse(content) } catch { throw commandFailure('KERNEL_LEGACY_RUNTIME_CORRUPT', `运行副本文件不可解析：${rel}`, 503) }
    return { path, value }
  }
  const save = async (file, value) => {
    if (file) await writeFileDurable(file.path, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
  }
  const mark = (target, item, extra = {}) => {
    target.handoff = { itemId: item.id, type: item.type, originalState: item.originalState,
      snapshotDigest: item.snapshotDigest, ...extra }
  }
  const freezeTicket = new Map()
  const freezeReservation = new Map()
  const freezeWakeup = []
  const freezeInstanceRun = []
  for (const item of items) {
    if (item.type === 'ticket') freezeTicket.set(String(item.id).replace(/^ticket:/, ''), item)
    else if (item.type === 'reservation') freezeReservation.set(item.id, item)
    else if (item.type === 'wakeup') freezeWakeup.push(item)
    else if (item.type === 'instance-run') freezeInstanceRun.push(item)
  }
  // Tickets (live-state.json).
  const live = await stat('live-state.json')
  if (live && isObject(live.value)) {
    let changed = false
    const tickets = isObject(live.value.tickets) ? live.value.tickets : {}
    for (const [ticketId, item] of freezeTicket) {
      const ticket = tickets[ticketId]
      if (!isObject(ticket)) continue
      ticket.status = 'unknown'
      mark(ticket, item)
      changed = true
    }
    if (changed) await save(live, live.value)
  }
  // Coordination reservations and wakeups (coordination.json).
  const coordination = await stat('coordination.json')
  if (coordination && isObject(coordination.value)) {
    let changed = false
    const collaborations = Array.isArray(coordination.value.collaborations) ? coordination.value.collaborations : []
    for (const item of freezeReservation.values()) {
      const match = /^coordination:([^:]+):reservation:(.+)$/.exec(String(item.id))
      if (!match) continue
      const collab = collaborations.find(entry => isObject(entry) && entry.id === match[1])
      const reservations = Array.isArray(collab?.budget?.reservations) ? collab.budget.reservations : []
      const reservation = reservations.find(entry => isObject(entry) && entry.id === match[2])
      if (!reservation) continue
      reservation.state = 'unknown'
      reservation.unknownReason = 'workflow.handoff-unknown'
      mark(reservation, item)
      changed = true
    }
    const wakeups = Array.isArray(coordination.value.wakeups) ? coordination.value.wakeups : []
    for (const item of freezeWakeup) {
      const match = /^coordination:([^:]+):wakeup:(.+)$/.exec(String(item.id))
      if (!match) continue
      const wakeup = wakeups.find(entry => isObject(entry) && entry.id === match[2]
        && (entry.collaborationId === undefined || entry.collaborationId === match[1]))
      if (!wakeup) continue
      wakeup.status = 'unknown'
      wakeup.unknownReason = 'workflow.handoff-unknown'
      mark(wakeup, item)
      changed = true
    }
    if (changed) await save(coordination, coordination.value)
  }
  // Role instance runs (roles.json).
  const roles = await stat('roles.json')
  if (roles && isObject(roles.value) && freezeInstanceRun.length) {
    let changed = false
    const instances = Array.isArray(roles.value.instances) ? roles.value.instances : []
    for (const item of freezeInstanceRun) {
      const match = /^roles:([^:]+):run:(.+)$/.exec(String(item.id))
      if (!match) continue
      const instance = instances.find(entry => isObject(entry) && entry.id === match[1])
      const runs = Array.isArray(instance?.runs) ? instance.runs : []
      const run = runs.find(entry => isObject(entry) && entry.id === match[2])
      if (!run) continue
      run.status = 'unknown'
      run.unknownReason = 'workflow.handoff-unknown'
      delete run.endedAt
      delete run.outcome
      mark(run, item)
      changed = true
    }
    if (changed) await save(roles, roles.value)
  }
  // Workflow ledgers containing frozen reservations or bound tickets.
  const goals = new Set()
  for (const item of freezeReservation.values()) {
    const match = /^workflow:([^:]+):reservation:(.+)$/.exec(String(item.id))
    if (match) goals.add(match[1])
  }
  for (const item of items) {
    if (item.type === 'ticket' && isObject(item.snapshot) && typeof item.snapshot.goalId === 'string') {
      goals.add(item.snapshot.goalId)
    }
  }
  if (goals.size) {
    for (const goalId of [...goals].sort()) {
      const file = await stat(`workflow/${goalId}/state.json`)
      if (!file || !isObject(file.value)) continue
      const ledger = file.value
      const nodes = Array.isArray(ledger.nodes) ? ledger.nodes : []
      const reservations = Array.isArray(ledger.budget?.reservations) ? ledger.budget.reservations : []
      const goalFreezeReservations = []
      for (const item of freezeReservation.values()) {
        const match = /^workflow:([^:]+):reservation:(.+)$/.exec(String(item.id))
        if (match && match[1] === goalId) goalFreezeReservations.push(match[2])
      }
      for (const node of nodes) {
        if (!isObject(node) || HANDOFF_TERMINAL_NODES.has(String(node.status ?? ''))) continue
        const reservationBound = goalFreezeReservations.some(id => reservations.some(entry =>
          isObject(entry) && entry.id === id && (entry.nodeId === node.id || entry.taskId === node.id)))
        const ticketItem = node.ticketId ? freezeTicket.get(String(node.ticketId)) : undefined
        const ticketBound = Boolean(ticketItem
          && (ticketItem.snapshot?.goalId === undefined || ticketItem.snapshot.goalId === goalId))
        if (!reservationBound && !ticketBound) continue
        node.status = 'waiting-external'
        node.lastError = { reasonI18n: { code: 'workflow.handoff-unknown' },
          message: '旧控制者在飞接管：状态未知，需人工核对或迟到确认' }
        node.handoffUnknown = true
      }
      for (const item of freezeReservation.values()) {
        const match = /^workflow:([^:]+):reservation:(.+)$/.exec(String(item.id))
        if (!match || match[1] !== goalId) continue
        const reservation = reservations.find(entry => isObject(entry) && entry.id === match[2])
        if (!reservation) continue
        reservation.state = 'unknown'
        reservation.unknownReason = 'workflow.handoff-unknown'
        mark(reservation, item)
      }
      if (String(ledger.status ?? '') !== 'completed') ledger.status = 'waiting'
      ledger.reasonI18n = { code: 'workflow.handoff-unknown' }
      ledger.reason = '旧控制者在飞接管：状态未知，需人工核对或迟到确认'
      ledger.handoff = { digest: handoff.digest, unknown: true, itemCount: items.length }
      await save(file, ledger)
    }
  }
}

/** Deterministic ticket id for one workflow node action; the same action key always resolves to the same ticket. */
export function legacyWorkflowTicketIdOf(actionKey) {
  return `tkt_${sha256(canonicalJson({ schema: LEGACY_WORKFLOW_TICKET_SCHEMA, actionKey: String(actionKey) })).slice(0, 16)}`
}

function repoFields(config, repoId) {
  const repos = Array.isArray(config?.repos) ? config.repos : []
  const repo = repos.find(entry => isObject(entry) && entry.id === repoId)
    ?? repos.find(entry => isObject(entry) && entry.id === config?.defaultRepo)
    ?? (isObject(repos[0]) ? repos[0] : undefined)
  return {
    scope: String(repo?.id ?? (repoId ? String(repoId) : '')),
    baseBranch: typeof repo?.baseBranch === 'string' ? repo.baseBranch : (typeof config?.baseBranch === 'string' ? config.baseBranch : ''),
    targetBranch: typeof repo?.gitlab?.targetBranch === 'string' ? repo.gitlab.targetBranch : '',
  }
}

/** @param {any} input */
function buildTicketRecord(input) {
  const { config, ticketId, title, body, repoId, goalId, channelId, deliverable, workflow, origin, at } = input
  const fields = repoFields(config, repoId)
  const ticket = {
    id: ticketId,
    ...(repoId ? { repoId: String(repoId) } : {}),
    ...(fields.scope ? { scope: fields.scope } : {}),
    title: String(title ?? '').slice(0, 160),
    body: String(body ?? ''),
    createdAt: at,
    updatedAt: at,
    source: 'manual',
    status: 'queued',
    stage: 'queued',
    ...(fields.baseBranch ? { baseBranch: fields.baseBranch } : {}),
    ...(fields.targetBranch ? { targetBranch: fields.targetBranch } : {}),
    ...(goalId ? { goalId: String(goalId) } : {}),
    ...(channelId ? { channelId: String(channelId) } : {}),
    origin: { source: 'kernel-compat', ...(isObject(origin) ? origin : {}) },
    routeSelection: { deliverable: deliverable === 'change' ? 'change' : 'report' },
    ...(workflow ? { workflow } : {}),
    assignments: [],
    links: { branch: null, mergeRequest: null, pipeline: null },
    runId: null,
  }
  appendActivity(ticket, { kind: 'created', actorKind: 'system', detail: '内核兼容入口登记旧工单', at })
  return ticket
}

function findTicketByAction(liveDoc, actionId, ticketId) {
  const tickets = isObject(liveDoc?.tickets) ? liveDoc.tickets : {}
  const direct = ticketId ? tickets[ticketId] : undefined
  if (isObject(direct)) return direct
  return Object.values(tickets).find(ticket => isObject(ticket)
    && (ticket.workflow?.key === actionId || ticket.origin?.actionId === actionId))
}

function appendTicket(doc, ticket) {
  if (!isObject(doc.tickets)) doc.tickets = {}
  doc.tickets[ticket.id] = ticket
  const order = Array.isArray(doc.ticketOrder) ? doc.ticketOrder : []
  doc.ticketOrder = [...order.filter(id => id !== ticket.id), ticket.id]
}

/**
 * Default in-kernel legacy executor for `dispatchLegacyTicket`: record a deterministic queued ticket in the working
 * copy. A ticket already present there (same id, workflow key or action id) is adopted instead of created twice.
 * @param {{ store?: any, actionId?: string, ticketId?: string, input?: any }} options
 */
async function executeLegacyTicketLocked(options = {}) {
  const { store, actionId, ticketId, input } = options
  await ensureLegacyRuntime({ store })
  const config = loadLiveConfig(runtimeStateDir(store)).config
  const liveDoc = await readRuntimeJson(store, 'live-state.json') ?? { schemaVersion: 1, tickets: {}, ticketOrder: [], runs: [] }
  if (!isObject(liveDoc.tickets)) liveDoc.tickets = {}
  const existing = findTicketByAction(liveDoc, actionId, ticketId)
  if (existing) return { state: 'completed', reconciled: true, ticket: existing }
  const at = new Date().toISOString()
  const ticket = buildTicketRecord({
    config, ticketId, title: input.title, body: input.body, repoId: input.repoId, goalId: input.goalId,
    channelId: input.channelId, deliverable: input.deliverable, origin: { actionId }, at,
  })
  appendTicket(liveDoc, ticket)
  await writeRuntimeJson(store, 'live-state.json', liveDoc)
  return { state: 'completed', ticket }
}

const SETTLEMENT_USAGE_FIELDS = [
  ['input_tokens', 'inputTokens'],
  ['output_tokens', 'outputTokens'],
  ['total_tokens', 'totalTokens'],
]

function normalizeSettlementUsage(raw, label = 'usage') {
  const fail = message => { throw commandFailure('KERNEL_LEGACY_TICKET_INVALID', message, 400) }
  if (!isObject(raw)) fail(`${label} 必须是对象`)
  const allowed = new Set(SETTLEMENT_USAGE_FIELDS.flatMap(([snake, camel]) => [snake, camel]))
  for (const key of Object.keys(raw)) if (!allowed.has(key)) fail(`${label} 含未知字段：${key}`)
  const normalized = {}
  for (const [snake, camel] of SETTLEMENT_USAGE_FIELDS) {
    const values = []
    for (const key of [snake, camel]) {
      if (raw[key] === undefined) continue
      const value = raw[key]
      if (!Number.isSafeInteger(value) || value < 0) fail(`${label}.${key} 必须是非负安全整数`)
      values.push(value)
    }
    if (values.length === 0) continue
    if (values.some(value => value !== values[0])) fail(`${label} 字段别名冲突：${snake}/${camel}`)
    normalized[snake] = values[0]
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined
}

function normalizeSettlementOutcome(outcome) {
  const fail = message => { throw commandFailure('KERNEL_LEGACY_TICKET_INVALID', message, 400) }
  if (!isObject(outcome)) fail('旧工单结果必须是 JSON 对象')
  const allowed = new Set(['status', 'report', 'candidate', 'runId', 'error', 'usage', 'worker'])
  for (const key of Object.keys(outcome)) if (!allowed.has(key)) fail(`旧工单结果含未知字段：${key}`)
  const status = typeof outcome.status === 'string' ? outcome.status.trim() : ''
  if (!LEGACY_TICKET_STATUSES.has(status)) fail(`未知旧工单状态：${status || '（空）'}`)
  let report
  if (outcome.report !== undefined) {
    if (typeof outcome.report !== 'string') fail('report 必须是字符串')
    if (outcome.report.length > MAX_SETTLE_REPORT) fail(`report 过长（最多 ${MAX_SETTLE_REPORT} 个字符）`)
    report = outcome.report
  }
  let candidate
  if (outcome.candidate !== undefined) {
    if (!isObject(outcome.candidate)) fail('candidate 必须是对象')
    for (const key of Object.keys(outcome.candidate)) if (!['commit', 'digest', 'id'].includes(key)) fail(`candidate 含未知字段：${key}`)
    const commit = typeof outcome.candidate.commit === 'string' ? outcome.candidate.commit.trim() : ''
    if (!commit) fail('candidate.commit 不能为空')
    if (commit.length > 100) fail('candidate.commit 过长（最多 100 个字符）')
    const digest = outcome.candidate.digest === undefined ? undefined : String(outcome.candidate.digest).trim()
    if (digest !== undefined && digest.length > 140) fail('candidate.digest 过长（最多 140 个字符）')
    const id = outcome.candidate.id === undefined ? undefined : String(outcome.candidate.id).trim()
    if (id !== undefined && id.length > 100) fail('candidate.id 过长（最多 100 个字符）')
    candidate = { commit, ...(digest ? { digest } : {}), ...(id ? { id } : {}) }
  }
  let runId
  if (outcome.runId !== undefined) {
    if (typeof outcome.runId !== 'string') fail('runId 必须是字符串')
    const value = outcome.runId.trim()
    if (value.length > 80) fail('runId 过长（最多 80 个字符）')
    if (value) runId = value
  }
  let error
  if (outcome.error !== undefined) {
    if (typeof outcome.error !== 'string') fail('error 必须是字符串')
    const value = outcome.error.trim()
    if (value.length > 300) fail('error 过长（最多 300 个字符）')
    if (value) error = value
  }
  const usageFromTop = outcome.usage === undefined ? undefined : normalizeSettlementUsage(outcome.usage, 'usage')
  let usageFromWorker
  if (outcome.worker !== undefined) {
    if (!isObject(outcome.worker)) fail('worker 必须是对象')
    for (const key of Object.keys(outcome.worker)) if (key !== 'usage') fail(`worker 含未知字段：${key}`)
    if (outcome.worker.usage !== undefined) {
      usageFromWorker = normalizeSettlementUsage(outcome.worker.usage, 'worker.usage')
    }
  }
  if (usageFromTop && usageFromWorker && JSON.stringify(usageFromTop) !== JSON.stringify(usageFromWorker)) {
    fail('usage 与 worker.usage 不一致')
  }
  const usage = usageFromTop ?? usageFromWorker
  return {
    status,
    ...(report !== undefined ? { report } : {}),
    ...(candidate ? { candidate } : {}),
    ...(runId ? { runId } : {}),
    ...(error ? { error } : {}),
    ...(usage ? { usage } : {}),
  }
}

function settlementRunIdOf(ticket, outcome) {
  return outcome.runId || textOf(ticket?.runId) || textOf(ticket?.workflowHold?.runId) || undefined
}

function recordedRunUsageOf(liveDoc, runId) {
  if (!runId || !Array.isArray(liveDoc?.runs)) return undefined
  const run = liveDoc.runs.find(entry => isObject(entry) && entry.id === runId)
  const raw = isObject(run?.worker) && run.worker.usage !== undefined ? run.worker.usage : run?.usage
  if (!isObject(raw)) return undefined
  try { return normalizeSettlementUsage(raw) } catch { return undefined }
}

function planSettlementRun(liveDoc, ticket, outcome, runId) {
  if (!runId) return null
  const failConflict = () => {
    throw commandFailure('KERNEL_LEGACY_TICKET_CONFLICT',
      `运行 ${runId} 归属与工单 ${textOf(ticket.id)} 不一致`, 409)
  }
  const runs = Array.isArray(liveDoc?.runs) ? liveDoc.runs : []
  const existing = runs.find(entry => isObject(entry) && entry.id === runId)
  const ticketId = textOf(ticket.id)
  const goalId = textOf(ticket.goalId) || textOf(ticket.workflow?.goalId)
  const nodeId = textOf(ticket.workflow?.nodeId)
  const usage = outcome.usage ? { ...outcome.usage } : undefined
  if (existing) {
    const existingTicket = textOf(existing.ticketId)
    if (existingTicket && existingTicket !== ticketId) failConflict()
    const existingGoal = textOf(existing.goalId) || textOf(existing.workflow?.goalId)
    if (goalId && existingGoal && existingGoal !== goalId) failConflict()
    const existingNode = textOf(existing.nodeId) || textOf(existing.workflow?.nodeId)
    if (nodeId && existingNode && existingNode !== nodeId) failConflict()
    return { create: false, existing, ticketId, usage }
  }
  return {
    create: true,
    run: {
      id: runId, ticketId, status: outcome.status,
      ...(goalId ? { goalId } : {}),
      ...(nodeId ? { nodeId } : {}),
      ...(usage ? { worker: { usage } } : {}),
    },
  }
}

function applySettlementRun(liveDoc, plan) {
  if (!plan) return
  if (plan.create) {
    if (!Array.isArray(liveDoc.runs)) liveDoc.runs = []
    liveDoc.runs.push(plan.run)
    return
  }
  const run = plan.existing
  if (!textOf(run.ticketId)) run.ticketId = plan.ticketId
  if (plan.usage) {
    run.worker = { ...(isObject(run.worker) ? run.worker : {}), usage: { ...plan.usage } }
  }
}

function applySettlementOutcome(ticket, outcome, at) {
  ticket.status = outcome.status
  ticket.updatedAt = at
  delete ticket.handoff
  delete ticket.unknownReason
  if (outcome.report !== undefined) {
    ticket.links = {
      ...(isObject(ticket.links) ? ticket.links : {}),
      report: { ...(isObject(ticket.links?.report) ? ticket.links.report : {}), text: outcome.report, at },
    }
  }
  if (outcome.candidate) {
    ticket.workflowHold = { ...(isObject(ticket.workflowHold) ? ticket.workflowHold : {}), candidate: { ...outcome.candidate } }
  }
  if (outcome.runId) ticket.runId = outcome.runId
  if (outcome.error) ticket.error = outcome.error
  if (outcome.status === 'failed' && quotaFailure(outcome.error)) ticket.quotaWait = quotaFailure(outcome.error)
  else delete ticket.quotaWait
  appendActivity(ticket, { kind: 'run', actorKind: 'agent', detail: `旧执行器回写状态 ${outcome.status}`, at })
}

/**
 * Record an old-executor result on one runtime ticket. Repeated identical settlements are idempotent; a different
 * result for an already terminal ticket is a conflict instead of overwriting history.
 * @param {{ store?: any, ticketId?: string, outcome?: any }} options
 */
async function settleLegacyTicketLocked(options = {}) {
  const { store, ticketId, outcome } = options
  const id = textOf(ticketId)
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{1,79}$/.test(id)) {
    throw commandFailure('KERNEL_LEGACY_TICKET_INVALID', '工单 ID 不合法', 400)
  }
  const incoming = normalizeSettlementOutcome(outcome)
  await ensureLegacyRuntime({ store })
  const liveDoc = await readRuntimeJson(store, 'live-state.json')
  const ticket = isObject(liveDoc?.tickets) ? liveDoc.tickets[id] : undefined
  if (!isObject(ticket)) throw commandFailure('KERNEL_LEGACY_TICKET_UNKNOWN', `未知旧工单：${id}`, 404)
  const at = new Date().toISOString()
  const runId = settlementRunIdOf(ticket, incoming)
  if (incoming.usage && !runId) {
    throw commandFailure('KERNEL_LEGACY_TICKET_INVALID', '旧工单结果携带 usage 但缺少可解析的 runId', 400)
  }
  const runPlan = planSettlementRun(liveDoc, ticket, incoming, runId)
  if (TERMINAL_TICKET_STATUSES.has(String(ticket.status ?? ''))) {
    const same = ticket.status === incoming.status
      && (incoming.report === undefined || ticket.links?.report?.text === incoming.report)
      && (incoming.candidate === undefined || (isObject(ticket.workflowHold?.candidate)
        && ticket.workflowHold.candidate.commit === incoming.candidate.commit
        && (incoming.candidate.digest === undefined || ticket.workflowHold.candidate.digest === incoming.candidate.digest)
        && (incoming.candidate.id === undefined || ticket.workflowHold.candidate.id === incoming.candidate.id)))
      && (incoming.runId === undefined || ticket.runId === incoming.runId)
      && (incoming.error === undefined || ticket.error === incoming.error)
      && (incoming.usage === undefined || (() => {
        const recorded = recordedRunUsageOf(liveDoc, runId)
        return recorded !== undefined && JSON.stringify(recorded) === JSON.stringify(incoming.usage)
      })())
    if (same) return { ok: true, unchanged: true, ticket }
    throw commandFailure('KERNEL_LEGACY_TICKET_CONFLICT', `工单 ${id} 已是终态 ${ticket.status}：不能改写为 ${incoming.status}`, 409)
  }
  applySettlementRun(liveDoc, runPlan)
  applySettlementOutcome(ticket, incoming, at)
  await writeRuntimeJson(store, 'live-state.json', liveDoc)
  return { ok: true, ticket }
}

function validateLegacyTicketId(ticketId) {
  const id = textOf(ticketId)
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{1,79}$/.test(id)) {
    throw commandFailure('KERNEL_LEGACY_TICKET_INVALID', '工单 ID 不合法', 400)
  }
  return id
}

function cleanNoteOf(note, max = 500) {
  if (note === undefined || note === null) return ''
  if (typeof note !== 'string') throw commandFailure('KERNEL_LEGACY_TICKET_INVALID', 'note 必须是字符串', 400)
  const value = note.trim()
  if (value.length > max) throw commandFailure('KERNEL_LEGACY_TICKET_INVALID', `note 过长（最多 ${max} 个字符）`, 400)
  return value
}

/**
 * Record human acceptance on one runtime ticket, mirroring the old route's repository acceptance preconditions.
 * Repeated identical decisions are idempotent (no new activity); a changed decision updates the record.
 * @param {{ store?: any, ticketId?: string, ok?: boolean, note?: string, intents?: string[] }} [options]
 */
async function acceptLegacyTicketLocked(options = {}) {
  const { store, ticketId, ok = true, note, intents = [] } = options
  const id = validateLegacyTicketId(ticketId)
  if (typeof ok !== 'boolean') throw commandFailure('KERNEL_LEGACY_TICKET_INVALID', 'ok 必须是布尔值', 400)
  const cleanNote = cleanNoteOf(note)
  if (intents !== undefined && !Array.isArray(intents)) {
    throw commandFailure('KERNEL_LEGACY_TICKET_INVALID', 'intents 必须是数组', 400)
  }
  const cleanIntents = [...new Set((Array.isArray(intents) ? intents : [])
    .filter(value => typeof value === 'string' && ACCEPTANCE_INTENTS.has(value)))].slice(0, 5)
  await ensureLegacyRuntime({ store })
  const config = loadLiveConfig(runtimeStateDir(store)).config
  const liveDoc = await readRuntimeJson(store, 'live-state.json')
  const ticket = isObject(liveDoc?.tickets) ? liveDoc.tickets[id] : undefined
  if (!isObject(ticket)) throw commandFailure('KERNEL_LEGACY_TICKET_UNKNOWN', `未知旧工单：${id}`, 404)
  const repos = Array.isArray(config.repos) ? config.repos : []
  const repo = repos.find(item => isObject(item) && (item.id === ticket.repoId || item.id === ticket.scope))
    ?? repos.find(item => isObject(item) && item.id === config.defaultRepo)
    ?? repos.find(isObject)
  const mode = repo?.acceptance ?? 'deployed'
  if (mode === 'merged') {
    const merged = ticket.status === 'merged' || ticket.status === 'deployed' || ticket.links?.verification?.merged === true
    if (!merged) {
      throw commandFailure('KERNEL_COMPAT_ACCEPT_BLOCKED',
        `工单 ${id} 当前状态是 ${ticket.status}，${repo?.name ?? '该仓库'} 需要 MR 合入后才能验收`, 409)
    }
  } else if (ticket.status !== 'deployed') {
    throw commandFailure('KERNEL_COMPAT_ACCEPT_BLOCKED', `工单 ${id} 当前状态是 ${ticket.status}，只有已部署 UAT 的工单可以验收`, 409)
  }
  const existing = isObject(ticket.links?.acceptance) ? ticket.links.acceptance : undefined
  const existingIntents = Array.isArray(existing?.intents) ? existing.intents : []
  if (existing && existing.ok === ok && (existing.note ?? '') === cleanNote
    && canonicalJson([...existingIntents].sort()) === canonicalJson([...cleanIntents].sort())) {
    return { ok: true, unchanged: true, ticket }
  }
  const at = new Date().toISOString()
  const fromStatus = String(ticket.status ?? '')
  const acceptance = {
    ok, at,
    ...(ticket.links?.verification?.at ? { verificationAt: ticket.links.verification.at } : {}),
    ...(cleanNote ? { note: cleanNote } : {}),
    ...(cleanIntents.length ? { intents: cleanIntents } : {}),
  }
  ticket.links = { ...(isObject(ticket.links) ? ticket.links : {}), acceptance }
  ticket.updatedAt = at
  appendActivity(ticket, { kind: 'acceptance', actorKind: 'user', from: fromStatus, to: ok ? 'accepted' : 'rejected',
    detail: [cleanNote, cleanIntents.length ? `intents: ${cleanIntents.join('/')}` : undefined].filter(Boolean).join(' · '),
    refs: { acceptanceAt: at, ...(cleanIntents.length ? { intents: cleanIntents } : {}) }, at })
  await writeRuntimeJson(store, 'live-state.json', liveDoc)
  return { ok: true, ticket }
}

/**
 * Dismiss one failed/unused runtime ticket, mirroring the old allowed statuses. No worktree cleanup happens here.
 * @param {{ store?: any, ticketId?: string, note?: string }} [options]
 */
async function dismissLegacyTicketLocked(options = {}) {
  const { store, ticketId, note } = options
  const id = validateLegacyTicketId(ticketId)
  const cleanNote = cleanNoteOf(note)
  await ensureLegacyRuntime({ store })
  const liveDoc = await readRuntimeJson(store, 'live-state.json')
  const ticket = isObject(liveDoc?.tickets) ? liveDoc.tickets[id] : undefined
  if (!isObject(ticket)) throw commandFailure('KERNEL_LEGACY_TICKET_UNKNOWN', `未知旧工单：${id}`, 404)
  if (ticket.status === 'dismissed') {
    const prior = ticket.links?.dismissal?.note ?? ''
    if (prior === cleanNote) return { ok: true, unchanged: true, ticket }
    throw commandFailure('KERNEL_LEGACY_TICKET_CONFLICT', `工单 ${id} 已忽略：不能改写忽略原因`, 409)
  }
  const dismissable = ['failed', 'ci-failed', 'deploy-failed', 'queued', 'ready', 'awaiting-answer']
  if (!dismissable.includes(String(ticket.status ?? ''))) {
    throw commandFailure('KERNEL_COMPAT_DISMISS_BLOCKED',
      `工单 ${id} 当前状态是 ${ticket.status}，只有失败、等待回答或尚未开始的工单可以忽略`, 409)
  }
  const at = new Date().toISOString()
  const fromStatus = String(ticket.status ?? '')
  ticket.status = 'dismissed'
  ticket.stage = 'done'
  ticket.updatedAt = at
  if (ticket.pendingQuestion !== undefined) delete ticket.pendingQuestion
  if (ticket.stopRequested !== undefined) delete ticket.stopRequested
  ticket.links = { ...(isObject(ticket.links) ? ticket.links : {}),
    dismissal: { fromStatus, at, ...(cleanNote ? { note: cleanNote } : {}) } }
  appendActivity(ticket, { kind: 'dismiss', actorKind: 'user', from: fromStatus, to: 'dismissed',
    ...(cleanNote ? { detail: cleanNote } : {}), at })
  await writeRuntimeJson(store, 'live-state.json', liveDoc)
  return { ok: true, ticket }
}

/**
 * Stop one legacy runtime ticket, mirroring old Engine.requestStop: queued tickets settle as stopped (`ready` with a
 * `stop` marker), running/preparing tickets receive `stopRequested`.
 * @param {{ store?: any, ticketId?: string, note?: string, by?: string }} [options]
 */
async function stopLegacyTicketLocked(options = {}) {
  const { store, ticketId, note, by } = options
  const id = validateLegacyTicketId(ticketId)
  const cleanNote = cleanNoteOf(note)
  const cleanBy = typeof by === 'string' ? by.trim().slice(0, 120) : ''
  if (by !== undefined && typeof by !== 'string') {
    throw commandFailure('KERNEL_LEGACY_TICKET_INVALID', 'by 必须是字符串', 400)
  }
  await ensureLegacyRuntime({ store })
  const liveDoc = await readRuntimeJson(store, 'live-state.json')
  const ticket = isObject(liveDoc?.tickets) ? liveDoc.tickets[id] : undefined
  if (!isObject(ticket)) throw commandFailure('KERNEL_LEGACY_TICKET_UNKNOWN', `未知旧工单：${id}`, 404)
  const status = String(ticket.status ?? '')
  if (!['working', 'running', 'queued', 'preparing'].includes(status)) {
    if (status === 'ready' && isObject(ticket.stop)) {
      return { ok: true, stopping: false, status: 'ready', ticket, alreadyStopped: true, unchanged: true }
    }
    if (status === 'awaiting-answer') {
      throw commandFailure('KERNEL_COMPAT_STOP_BLOCKED',
        '工单正在等 worker 的提问：请先回答；如果不需要这次改动，可以忽略这张工单。', 409)
    }
    throw commandFailure('KERNEL_COMPAT_STOP_BLOCKED', `工单当前状态为 ${status}，没有可停止的执行`, 409)
  }
  const at = new Date().toISOString()
  if (status === 'queued') {
    if (isObject(ticket.stop)) return { ok: true, stopping: false, status: 'ready', ticket, alreadyStopped: true, unchanged: true }
    const requested = { at, ...(cleanBy ? { by: cleanBy } : {}), ...(cleanNote ? { note: cleanNote } : {}) }
    ticket.stop = { ...requested, confirmedAt: at, runId: ticket.runId ?? null, mode: 'queued' }
    delete ticket.stopRequested
    ticket.status = 'ready'
    ticket.updatedAt = at
    appendActivity(ticket, { kind: 'run', actorKind: 'user', detail: '已停止排队中的工单', at,
      ...(ticket.runId ? { refs: { runId: ticket.runId } } : {}) })
    await writeRuntimeJson(store, 'live-state.json', liveDoc)
    return { ok: true, stopping: false, status: 'ready', ticket }
  }
  if (isObject(ticket.stopRequested)) {
    return { ok: true, stopping: status === 'working' || status === 'running', ticket, unchanged: true }
  }
  ticket.stopRequested = { at, ...(cleanBy ? { by: cleanBy } : {}), ...(cleanNote ? { note: cleanNote } : {}) }
  ticket.updatedAt = at
  appendActivity(ticket, { kind: 'run', actorKind: 'user', detail: '请求停止执行', at,
    ...(ticket.runId ? { refs: { runId: ticket.runId } } : {}) })
  await writeRuntimeJson(store, 'live-state.json', liveDoc)
  return { ok: true, stopping: status === 'working' || status === 'running', ticket }
}

function legacyActorOf(actor) {
  if (isObject(actor) && typeof actor.id === 'string' && actor.id.trim()) {
    return {
      kind: typeof actor.kind === 'string' && actor.kind.trim() ? actor.kind.trim() : 'operator',
      id: actor.id.trim().slice(0, 120),
    }
  }
  return { kind: 'local-operator', id: 'local-operator' }
}

function unverifiedTicketRun(liveDoc, ticket) {
  const runId = textOf(ticket?.runId)
  if (!runId) return undefined
  const runs = Array.isArray(liveDoc?.runs) ? liveDoc.runs : []
  const run = runs.find(entry => isObject(entry) && entry.id === runId)
  if (!run || run.status !== 'interrupted' || run.interruption?.canResume !== false) return undefined
  if (ticket.links?.runChecks?.[runId]) return undefined
  return { runId, reason: typeof run.interruption?.reason === 'string' ? run.interruption.reason : '' }
}

function resumableTicketRun(liveDoc, ticket) {
  const runs = Array.isArray(liveDoc?.runs) ? liveDoc.runs : []
  const usable = run => isObject(run) && RESUMABLE_RUN_STATUSES.has(String(run.status ?? ''))
  const ticketRunId = textOf(ticket?.runId)
  if (ticketRunId) {
    const preferred = runs.find(entry => isObject(entry) && entry.id === ticketRunId)
    if (usable(preferred)) return preferred
  }
  for (let index = runs.length - 1; index >= 0; index -= 1) {
    const run = runs[index]
    if (usable(run) && run.ticketId === ticket.id) return run
  }
  return undefined
}

/**
 * Record one controlled old HTTP ticket write as a deterministic intent in the runtime working copy. The action key
 * is checked before state guards so a replay after the first write returns the recorded intent instead of a conflict.
 * @param {{ store?: any, route?: string, ticketId?: string, payload?: any, actionId?: string, digest?: string,
 *   actor?: any }} [options]
 */
async function legacyTicketWriteLocked(options = {}) {
  const { store, route, ticketId, payload, actionId, digest, actor } = options
  const id = validateLegacyTicketId(ticketId)
  if (!isObject(payload)) throw commandFailure('KERNEL_COMPAT_WRITE_INVALID', '旧写调用请求体必须是 JSON 对象', 400)
  await ensureLegacyRuntime({ store })
  const liveDoc = await readRuntimeJson(store, 'live-state.json')
    ?? { schemaVersion: 1, cursor: 0, channelCursors: {}, tickets: {}, ticketOrder: [], runs: [] }
  if (!isObject(liveDoc.tickets)) liveDoc.tickets = {}
  if (!isObject(liveDoc.legacyHttpIntents)) liveDoc.legacyHttpIntents = {}
  const ledger = liveDoc.legacyHttpIntents
  const existing = ledger[actionId]
  const ticket = liveDoc.tickets[id]
  if (isObject(existing)) {
    if (existing.digest !== digest || existing.route !== route || existing.ticketId !== id) {
      throw commandFailure('KERNEL_LEGACY_ACTION_CONFLICT', `动作 ${actionId} 已用于不同的旧写请求`, 409)
    }
    if (!isObject(ticket)) throw commandFailure('KERNEL_LEGACY_TICKET_UNKNOWN', `未知旧工单：${id}`, 404)
    return {
      status: 200, replayed: true, actionId, intent: existing.intent, ticket,
      ...(isObject(existing.extra) ? existing.extra : {}),
    }
  }
  if (!isObject(ticket)) throw commandFailure('KERNEL_LEGACY_TICKET_UNKNOWN', `未知旧工单：${id}`, 404)
  const at = new Date().toISOString()
  const status = String(ticket.status ?? '')
  const blocked = (message, extra) => {
    const error = /** @type {any} */ (commandFailure('KERNEL_COMPAT_TICKET_WRITE_BLOCKED', message, 409))
    if (extra) error.extra = extra
    throw error
  }
  /** @param {string} detail @param {{ kind?: string, refs?: Record<string, any> }} [options] */
  const queueTicket = (detail, options = {}) => {
    const { kind, refs } = options
    const from = String(ticket.status ?? '')
    delete ticket.stop
    delete ticket.stopRequested
    ticket.status = 'queued'
    ticket.stage = 'queued'
    ticket.updatedAt = at
    appendActivity(ticket, {
      kind: kind ?? 'run', actorKind: 'user', from, to: 'queued', detail, at,
      ...(refs ? { refs } : {}),
    })
  }
  let queued = false
  let extra
  if (route === 'run') {
    const unverified = unverifiedTicketRun(liveDoc, ticket)
    if (unverified) {
      blocked('原运行退出情况待核对，无法启动新运行',
        { runId: unverified.runId, ...(unverified.reason ? { reason: unverified.reason } : {}) })
    }
    if (BUSY_LEGACY_TICKET_STATUSES.has(status) || status === 'gate-blocked'
      || TERMINAL_SUCCESS_TICKET_STATUSES.has(status)) {
      blocked(`工单 ${id} 当前状态是 ${status || '未知'}，不能登记运行`)
    }
    const label = payload.dryRun === true ? '干跑' : '执行'
    queueTicket(`登记运行意图：${label}${payload.backend ? `（后端 ${payload.backend}）` : ''}`, { kind: 'run' })
    queued = true
  } else if (route === 'publish') {
    if (!PUBLISHABLE_LEGACY_TICKET_STATUSES.has(status)) {
      blocked(`工单 ${id} 当前状态是 ${status || '未知'}，不能登记发布`)
    }
    const unverified = unverifiedTicketRun(liveDoc, ticket)
    if (unverified) {
      blocked('原运行退出情况待核对，无法发布',
        { runId: unverified.runId, ...(unverified.reason ? { reason: unverified.reason } : {}) })
    }
    queueTicket(`登记发布意图${payload.commitMessage ? `：${payload.commitMessage}` : ''}`, { kind: 'run' })
    queued = true
  } else if (route === 'revision') {
    if (['preparing', 'running', 'working', 'awaiting-answer'].includes(status)
      || TERMINAL_SUCCESS_TICKET_STATUSES.has(status) || ticket.links?.acceptance?.ok === true) {
      blocked(`工单 ${id} 当前状态是 ${status || '未知'}，不能再追加要求`)
    }
    const revision = { id: recordId('rev'), at, text: payload.text, actorKind: 'user' }
    ticket.revisions = [...(Array.isArray(ticket.revisions) ? ticket.revisions : []), revision]
    queueTicket(payload.text, { kind: 'revision', refs: { revisionId: revision.id } })
    queued = true
    extra = { revision }
  } else if (route === 'gate') {
    if (status !== 'gate-blocked') {
      blocked(`工单 ${id} 当前状态是 ${status || '未知'}，不在等待人工闸门决定`)
    }
    const action = payload.action
    const note = typeof payload.note === 'string' ? payload.note : ''
    ticket.links = {
      ...(isObject(ticket.links) ? ticket.links : {}),
      gateDecision: { action, ...(note ? { note } : {}), at, actionId },
    }
    delete ticket.pendingGate
    if (action === 'stop') {
      ticket.status = 'failed'
      ticket.updatedAt = at
      appendActivity(ticket, {
        kind: 'resume', actorKind: 'user', from: status, to: 'failed',
        detail: `stopped by human${note ? `: ${note}` : ''}`, at,
        ...(ticket.runId ? { refs: { runId: ticket.runId } } : {}),
      })
    } else {
      queueTicket(`登记闸门决定：${action}${note ? ` · ${note}` : ''}`, { kind: 'resume' })
      queued = true
    }
  } else if (route === 'answer') {
    if (status !== 'awaiting-answer') {
      blocked(`工单 ${id} 当前状态是 ${status || '未知'}，只有正在等待回答的工单可以提交回答`)
    }
    const answer = payload.answer.trim()
    const pending = ticket.pendingQuestion
    const question = typeof pending?.question === 'string' ? pending.question
      : typeof pending === 'string' ? pending : ''
    const answers = Array.isArray(ticket.answers) ? ticket.answers.slice(-19) : []
    answers.push({ at, question, answer: answer.slice(0, 2000) })
    ticket.answers = answers
    delete ticket.pendingQuestion
    queueTicket(answer, { kind: 'answer' })
    queued = true
  } else if (route === 'resume') {
    if (BUSY_LEGACY_TICKET_STATUSES.has(status) || TERMINAL_SUCCESS_TICKET_STATUSES.has(status)) {
      blocked(`工单 ${id} 当前状态是 ${status || '未知'}，不能恢复运行`)
    }
    const previous = resumableTicketRun(liveDoc, ticket)
    if (!previous) blocked(`工单 ${id} 没有可恢复的中断或停止运行`)
    const expectedRunId = payload.runId
    if (expectedRunId && (expectedRunId !== previous.id || (ticket.runId && expectedRunId !== ticket.runId))) {
      blocked('运行已变化，请刷新后查看当前运行')
    }
    if (previous.interruption?.canResume === false) {
      blocked('原运行退出情况待核对，不能从此运行继续执行')
    }
    queueTicket(`登记恢复运行意图：${previous.id}`, { kind: 'resume', refs: { runId: previous.id } })
    queued = true
  } else if (route === 'acknowledge-run') {
    const runId = payload.runId.trim()
    if (ticket.runId !== runId) blocked('待核对的运行已变化，请刷新后重试')
    const runs = Array.isArray(liveDoc.runs) ? liveDoc.runs : []
    const run = runs.find(entry => isObject(entry) && entry.id === runId)
    if (!run || run.status !== 'interrupted' || run.interruption?.canResume !== false) {
      blocked('当前运行不是待核对的中断运行')
    }
    const existingAck = isObject(ticket.links?.runChecks) ? ticket.links.runChecks[runId] : undefined
    if (isObject(existingAck)) {
      extra = { already: true, acknowledgement: existingAck }
    } else {
      const fallback = isObject(actor) && typeof actor.id === 'string' && actor.id.trim()
        ? actor.id.trim() : 'local-operator'
      const cleanBy = (typeof payload.by === 'string' && payload.by.trim() ? payload.by.trim() : fallback)
        .slice(0, 120) || 'local-operator'
      const acknowledgement = { runId, by: cleanBy, reason: payload.reason, at }
      ticket.links = {
        ...(isObject(ticket.links) ? ticket.links : {}),
        runChecks: { ...(isObject(ticket.links?.runChecks) ? ticket.links.runChecks : {}), [runId]: acknowledgement },
      }
      ticket.updatedAt = at
      appendActivity(ticket, {
        kind: 'run-check', actorKind: 'user',
        detail: `已核对中断运行并放行新运行：${payload.reason}`, at, refs: { runId },
      })
      extra = { already: false, acknowledgement }
    }
  } else {
    throw commandFailure('KERNEL_COMPAT_WRITE_UNSUPPORTED', `旧 HTTP 写代理暂不支持该写调用：${route}`, 409)
  }
  const intent = {
    actionId, route, ticketId: id, payload: { ...payload }, queued, state: queued ? 'queued' : 'recorded',
    at, actor: legacyActorOf(actor),
  }
  ledger[actionId] = {
    actionId, digest, route, ticketId: id, at, intent,
    ...(extra ? { extra } : {}),
  }
  await writeRuntimeJson(store, 'live-state.json', liveDoc)
  return {
    status: extra?.already === true ? 200 : 202, replayed: false, actionId, intent, ticket, queued,
    ...(extra ?? {}),
  }
}

/**
 * Merge an operator automation patch onto one runtime ticket, mirroring the old route's normalization and activity.
 * @param {{ store?: any, ticketId?: string, patch?: any }} [options]
 */
async function setLegacyTicketAutomationLocked(options = {}) {
  const { store, ticketId, patch } = options
  const id = validateLegacyTicketId(ticketId)
  if (!isObject(patch)) throw commandFailure('KERNEL_COMPAT_WRITE_INVALID', '自动化设置必须是 JSON 对象', 400)
  await ensureLegacyRuntime({ store })
  const liveDoc = await readRuntimeJson(store, 'live-state.json')
  const ticket = isObject(liveDoc?.tickets) ? liveDoc.tickets[id] : undefined
  if (!isObject(ticket)) throw commandFailure('KERNEL_LEGACY_TICKET_UNKNOWN', `未知旧工单：${id}`, 404)
  const at = new Date().toISOString()
  const { automation, error } = normalizeAutomation(patch, isObject(ticket.automation) ? ticket.automation : {}, Date.parse(at))
  if (error) throw commandFailure('KERNEL_COMPAT_TICKET_AUTOMATION_INVALID', error, 409)
  ticket.automation = automation
  ticket.updatedAt = at
  appendActivity(ticket, { kind: 'status', actorKind: 'user', detail: `自动化：${describeAutomation(automation) || '关闭'}`,
    refs: { automation: { mode: automation.mode, enabled: automation.enabled } }, at })
  await writeRuntimeJson(store, 'live-state.json', liveDoc)
  return { ok: true, ticket, automation }
}

const GOAL_ACTION_MAX_ACTIVITY = 200
const ALLOWED_GOAL_ACTIONS = new Set([
  'goal.stop', 'goal.resume', 'goal.close', 'goal.cancel', 'goal.range', 'goal.notify',
  'ac.confirm', 'ac.request-evidence',
  'workflow.confirm', 'workflow.decide', 'workflow.retry', 'workflow.resolve-finding',
  'workflow.reconcile-program', 'workflow.accept', 'workflow.validation.import',
])
const GOAL_ACTION_KEYS = {
  'goal.stop': new Set(['note', 'by']),
  'goal.resume': new Set(),
  'goal.close': new Set(),
  'goal.cancel': new Set(),
  'goal.range': new Set(['scope', 'env', 'mode', 'maxRounds', 'maxTickets', 'budgetTokens', 'reason', 'requestId',
    'expectedRevision', 'expectedTarget', 'expectedBudgetRevision', 'expectedBudgetSnapshot']),
  'goal.notify': new Set(['chatId']),
  'ac.confirm': new Set(['acId', 'result', 'evidence', 'evidenceRefs', 'expectedRevision', 'expectedTarget', 'requestId']),
  'ac.request-evidence': new Set(['acId', 'note', 'expectedRevision', 'expectedTarget', 'requestId']),
  'workflow.confirm': new Set(['target', 'environment', 'expectedRevision', 'expectedTarget']),
  'workflow.decide': new Set(['acId', 'reason', 'expectedRevision', 'expectedTarget', 'expectedFailureDigest']),
  'workflow.retry': new Set(['nodeId', 'expectedRevision', 'expectedTarget', 'requestId', 'expectedRetrySnapshot']),
  'workflow.resolve-finding': new Set(['findingId', 'note', 'expectedTarget', 'expectedRevision', 'expectedFindingDigest', 'requestId']),
  // The operator is always injected by the server; a request-body `actor` is accepted only to be ignored.
  'workflow.reconcile-program': new Set(['slotId', 'outcome', 'reason', 'expectedRevision', 'expectedTarget', 'requestId', 'actor']),
  'workflow.accept': new Set(['expectedRevision', 'expectedTarget', 'expectedAcceptanceDigest', 'requestId', 'note', 'actor']),
  'workflow.validation.import': new Set(['records', 'inputs', 'requestId', 'attempt', 'environment', 'actor']),
}

function normalizeLegacyScope(scope) {
  const list = typeof scope === 'string' ? scope.split(/[,，、\s]+/).filter(Boolean) : scope
  if (!Array.isArray(list)) return []
  return list
    .map(entry => {
      if (typeof entry === 'string') {
        const text = entry.trim()
        if (!text) return undefined
        return /^AC-/i.test(text) ? { uc: '', acIds: [text.toUpperCase()] } : { uc: text.toUpperCase(), acIds: [] }
      }
      return {
        uc: typeof entry?.uc === 'string' ? entry.uc.trim() : '',
        acIds: Array.isArray(entry?.acIds) ? entry.acIds.filter(value => typeof value === 'string' && value.trim()) : [],
      }
    })
    .filter(entry => entry && (entry.uc || entry.acIds.length))
}

function boundedLegacyInt(value, fallback, min, max) {
  const number = Number(value)
  return Number.isFinite(number) ? Math.min(max, Math.max(min, Math.floor(number))) : fallback
}

const compatActorOf = () => ({ kind: 'local-operator', id: 'local-operator' })

function legacyOperatorOf(actor) {
  const value = actor && typeof actor === 'object' && !Array.isArray(actor)
    ? { ...actor }
    : typeof actor === 'string' && actor.trim()
      ? { kind: 'operator', id: actor.trim() }
      : compatActorOf()
  if (!Object.values(value).some(entry => typeof entry === 'string' && entry.trim())) {
    throw commandFailure('KERNEL_COMPAT_WRITE_INVALID',
      '操作者（actor）不能为空：须提供非空字符串或含非空字符串字段的对象', 400)
  }
  return value
}

const legacyTargetOf = value => (typeof value === 'string' ? value.trim() : canonicalJson(value ?? null))

async function loadLegacyEvidenceScene({ stateRoot, goalId, ledger, contract }) {
  const listed = await listLegacyRecords({ stateRoot, goalId, ledger })
  if (listed.unreadable.length) {
    throw commandFailure('KERNEL_LEGACY_RECORD_CORRUPT',
      `验证台账有 ${listed.unreadable.length} 条原件缺失、不可读或与摘要不符：恢复原件后重新核对`, 409)
  }
  const evidence = [...listed.verification, ...listed.exception]
  const snapshotDigest = acceptanceSnapshotOf(contract, evidence.map(record => ({
    id: record.id, kind: record.kind, digest: recordDigest(record),
  })))
  return { listed, evidence, snapshotDigest }
}

function assertLegacyEvidenceRefs(ledger, evidence) {
  const refs = Array.isArray(ledger.recordRefs) ? ledger.recordRefs : []
  for (const record of evidence) {
    const matches = refs.filter(ref => isObject(ref) && ref.id === record.id)
    if (matches.length !== 1 || !legacyRecordRefMatches(matches[0], record)) {
      throw commandFailure('KERNEL_LEGACY_RECORD_CORRUPT',
        `证据记录 ${record.id} 的索引缺失或与原件不符：待核对`, 409)
    }
  }
}

function markLegacyGoalAccepted(goal, at) {
  let changed = false
  const set = (key, value) => { if (goal[key] !== value) { goal[key] = value; changed = true } }
  set('state', 'done')
  set('phase', 'verdict')
  set('endpoint', 'report-delivered')
  if (Array.isArray(goal.doneWhen)) {
    goal.doneWhen = goal.doneWhen.map(entry => {
      if (!isObject(entry)) return entry
      if (entry.id === 'uat_deployed_ok') {
        if (entry.state === 'met' && entry.label === '验证报告已签收'
          && entry.detail === '本次声明终点为报告签收，未声明合并或部署') return entry
        changed = true
        return { ...entry, state: 'met', label: '验证报告已签收', detail: '本次声明终点为报告签收，未声明合并或部署' }
      }
      if (entry.id === 'all_acs_verified' && entry.state !== 'met') { changed = true; return { ...entry, state: 'met' } }
      return entry
    })
  }
  const activity = Array.isArray(goal.activity) ? goal.activity : []
  const last = activity.at(-1)
  if (!(isObject(last) && last.kind === 'verdict' && last.text === '验证报告已签收，未声明合并或部署')) {
    goal.activity = [...activity, { at, kind: 'verdict', text: '验证报告已签收，未声明合并或部署' }]
      .slice(-GOAL_ACTION_MAX_ACTIVITY)
    changed = true
  }
  if (changed) goal.updatedAt = at
  return changed
}

function requireGoalWorkflow(goal) {
  if (!isObject(goal.workflowRef)) {
    throw commandFailure('KERNEL_COMPAT_WRITE_UNSUPPORTED', '这个目标不是工作流目标：先在仓库设置里启用目标级工作流', 409)
  }
}

function assertWorkflowMovable(goal) {
  if (String(goal.state ?? '') === 'done') {
    throw commandFailure('KERNEL_COMPAT_GOAL_ACTION_BLOCKED', '目标已收口：要接着做请「沿用范围建新目标」。', 409)
  }
  if (goal.stopped === true) {
    throw commandFailure('KERNEL_COMPAT_GOAL_ACTION_BLOCKED', '目标已叫停：先恢复目标，再操作工作流。', 409)
  }
  if (String(goal.state ?? '') === 'queued') {
    throw commandFailure('KERNEL_COMPAT_GOAL_ACTION_BLOCKED', '目标还在排队：先启动目标，再操作工作流。', 409)
  }
}

function pushGoalActivity(goal, entry) {
  goal.activity = [...(Array.isArray(goal.activity) ? goal.activity : []), entry].slice(-GOAL_ACTION_MAX_ACTIVITY)
}

/** Adapters share the round journal protocol under the kernel's existing single-writer runtime lock. */
function legacyRoundStores(store, goalsDoc, ledger) {
  const stateRoot = runtimeStateDir(store), goalId = ledger.goalId
  const workflow = {
    goalId, dir: join(stateRoot, 'workflow', goalId), file: join(stateRoot, 'workflow', goalId, 'state.json'),
    ensureLoaded: () => ledger,
    atomic: async mutate => { const result = await mutate(ledger); await writeRuntimeJson(store, `workflow/${goalId}/state.json`, ledger); return result },
    getRecord: async id => {
      const record = await readLegacyRecord({ stateRoot, goalId, id })
      const ref = ledger.recordRefs.find(entry => entry.id === id)
      if (record && ref && !legacyRecordRefMatches(ref, record)) throw roundError('workflow.round-adjustment-pending', '轮次原件与索引不符')
      return record
    },
    appendRecord: async record => {
      const result = await appendLegacyRecord({ stateRoot, goalId, ledger, record })
      await writeRuntimeJson(store, `workflow/${goalId}/state.json`, ledger)
      return result
    },
  }
  const goals = {
    file: join(stateRoot, 'goals.json'), get: id => goalsDoc.goals.find(entry => entry.id === id),
    atomic: async (mutate, /** @type {{ persistIf?: (result: any) => boolean }} */ { persistIf = () => true } = {}) => {
      const result = await mutate(goalsDoc)
      if (persistIf(result)) await writeRuntimeJson(store, 'goals.json', goalsDoc)
      return result
    },
  }
  return { goals, workflow }
}

async function legacyRoundFactsAt(stateRoot, goal, config) {
  const read = rel => readFile(join(stateRoot, ...rel.split('/')), 'utf8')
    .then(JSON.parse).catch(error => { if (error?.code === 'ENOENT') return undefined; throw error })
  const live = await read('live-state.json') ?? {}
  const operations = await read('operations.json')
  return { goal, workflow: configRepos(config).find(entry => entry.id === (goal.repo ?? goal.repoId))?.workflow,
    tickets: Object.values(live.tickets ?? {}), runs: mergeRunLedgers(Object.values(operations?.items ?? {}), live.runs ?? []) }
}

async function legacyRoundFacts(store, goal, config = loadLiveConfig(runtimeStateDir(store)).config) {
  return legacyRoundFactsAt(runtimeStateDir(store), goal, config)
}

/** Deterministic retry snapshot from the runtime copy, exported so tests and the write proxy share one computation. */
export async function legacyRetrySnapshot(stateRoot, goal, ledger, nodeId) {
  const node = (ledger.nodes ?? []).find(entry => String(entry?.id) === String(nodeId))
  if (!node) throw commandFailure('KERNEL_LEGACY_WORKFLOW_NODE_UNKNOWN', `目标 ${goal.id} 没有节点 ${nodeId || '（空）'}`, 404)
  const facts = await legacyRoundFactsAt(stateRoot, goal, loadLiveConfig(stateRoot).config)
  return retryEligibilityOf(ledger, node, facts).snapshot
}

/**
 * Apply one allowlisted legacy goal action to the runtime working copy (old GoalStore semantics subset).
 * @param {{ store?: any, goalId?: string, action?: string, payload?: any, actor?: any }} [options]
 */
async function legacyGoalActionLocked(options = {}) {
  const { store, goalId, action, payload } = options
  const id = textOf(goalId)
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{1,79}$/.test(id)) {
    throw commandFailure('KERNEL_COMPAT_WRITE_INVALID', '目标 ID 不合法', 400)
  }
  if (typeof action !== 'string' || !ALLOWED_GOAL_ACTIONS.has(action)) {
    throw commandFailure('KERNEL_COMPAT_WRITE_UNSUPPORTED',
      `旧 HTTP 写代理暂不支持目标动作：${String(action ?? '')}`, 409)
  }
  const body = payload === undefined || payload === null ? {} : payload
  if (!isObject(body)) throw commandFailure('KERNEL_COMPAT_WRITE_INVALID', 'payload 必须是 JSON 对象', 400)
  for (const key of Object.keys(body)) {
    if (!GOAL_ACTION_KEYS[action].has(key)) {
      throw commandFailure('KERNEL_COMPAT_WRITE_INVALID', `目标动作 ${action} 含未知字段：${key}`, 400)
    }
  }
  await ensureLegacyRuntime({ store })
  const goalsDoc = await readRuntimeJson(store, 'goals.json') ?? { version: 1, next: 1, goals: [], pending: {} }
  if (!Array.isArray(goalsDoc.goals)) goalsDoc.goals = []
  const goal = goalsDoc.goals.find(item => isObject(item) && item.id === id)
  if (!goal) throw commandFailure('KERNEL_LEGACY_GOAL_UNKNOWN', `未知旧目标：${id}`, 404)
  const at = new Date().toISOString()
  const ledgerRel = `workflow/${id}/state.json`
  const readLedger = async () => {
    const ledger = await readRuntimeJson(store, ledgerRel)
    if (!isObject(ledger)) {
      throw commandFailure('KERNEL_COMPAT_GOAL_ACTION_BLOCKED', `目标 ${id} 的工作流台账不存在或不可读`, 409)
    }
    if (action === 'workflow.retry' || (action === 'goal.range' && body.maxRounds !== undefined)) {
      const problem = workflowStructureProblem(ledger, { legacyShape: true })
      if (problem) throw commandFailure('KERNEL_COMPAT_GOAL_ACTION_BLOCKED', `工作流台账结构不可核对：${problem}`, 409)
    }
    if (!Array.isArray(ledger.nodes)) ledger.nodes = []
    if (!Array.isArray(ledger.recordRefs)) ledger.recordRefs = []
    if (!Array.isArray(ledger.findings)) ledger.findings = []
    return ledger
  }
  const writeLedger = ledger => writeRuntimeJson(store, ledgerRel, ledger)
  const stateRoot = runtimeStateDir(store)
  const assertExpected = contract => {
    if (body.expectedRevision !== undefined && body.expectedRevision !== null
      && Number(body.expectedRevision) !== Number(contract.revision)) {
      throw commandFailure('KERNEL_COMPAT_GOAL_ACTION_BLOCKED',
        `契约修订已变（当前 r${contract.revision}）：请刷新后再操作`, 409)
    }
    if (body.expectedTarget !== undefined && body.expectedTarget !== null
      && String(body.expectedTarget) !== String(contract.target ?? '')) {
      throw commandFailure('KERNEL_COMPAT_GOAL_ACTION_BLOCKED', '被测版本已变：请刷新后再操作', 409)
    }
  }
  const requestKeyOf = (value, { required = false } = {}) => {
    if (value === undefined || value === null) {
      if (required) throw commandFailure('KERNEL_COMPAT_WRITE_INVALID', 'requestId 不能为空', 400)
      return ''
    }
    if (typeof value !== 'string' || !value.trim()) {
      throw commandFailure('KERNEL_COMPAT_WRITE_INVALID', 'requestId 须为 1 到 160 个字符', 400)
    }
    const key = value.trim()
    if (key.length > 160) throw commandFailure('KERNEL_COMPAT_WRITE_INVALID', 'requestId 须为 1 到 160 个字符', 400)
    return key
  }
  const comparableRecord = value => canonicalJson({ ...value, id: '', kind: '', at: '' })

  if (action === 'goal.stop') {
    const cleanNote = cleanNoteOf(body.note)
    if (body.by !== undefined && typeof body.by !== 'string') {
      throw commandFailure('KERNEL_COMPAT_WRITE_INVALID', 'by 必须是字符串', 400)
    }
    if (String(goal.state ?? '') === 'done') {
      throw commandFailure('KERNEL_COMPAT_GOAL_ACTION_BLOCKED', '目标已收口，不能再叫停。', 409)
    }
    let changed = false
    if (goal.stopped !== true) {
      goal.stopped = true
      goal.updatedAt = at
      pushGoalActivity(goal, { at, kind: 'stop', text: cleanNote || '目标已停止',
        ...(cleanNote ? {} : { textI18n: { code: 'goals.activity.stopped' } }) })
      changed = true
    }
    // Stopping the goal also sends the stop request to its open Tickets (queued → ready, running → stopRequested).
    const liveDoc = await readRuntimeJson(store, 'live-state.json')
    const stoppedTickets = []
    let liveChanged = false
    if (isObject(liveDoc?.tickets)) {
      for (const ticket of Object.values(liveDoc.tickets)) {
        if (!isObject(ticket) || ticket.goalId !== id) continue
        const status = String(ticket.status ?? '')
        if (!['working', 'running', 'queued', 'preparing'].includes(status)) continue
        const requested = { at, ...(cleanNote ? { note: cleanNote } : {}) }
        if (status === 'queued') {
          if (isObject(ticket.stop)) continue
          ticket.stop = { ...requested, confirmedAt: at, runId: ticket.runId ?? null, mode: 'queued' }
          delete ticket.stopRequested
          ticket.status = 'ready'
          ticket.updatedAt = at
          appendActivity(ticket, { kind: 'run', actorKind: 'user', detail: '已停止排队中的工单', at })
        } else {
          if (isObject(ticket.stopRequested)) continue
          ticket.stopRequested = requested
          ticket.updatedAt = at
          appendActivity(ticket, { kind: 'run', actorKind: 'user', detail: '请求停止执行', at })
        }
        stoppedTickets.push(ticket.id)
        liveChanged = true
      }
    }
    if (liveChanged) await writeRuntimeJson(store, 'live-state.json', liveDoc)
    if (changed) await writeRuntimeJson(store, 'goals.json', goalsDoc)
    return { ok: true, goal, stoppedTickets, ...(changed ? {} : { unchanged: true }) }
  }

  if (action === 'goal.resume') {
    if (String(goal.state ?? '') === 'done') {
      throw commandFailure('KERNEL_COMPAT_GOAL_ACTION_BLOCKED', '目标已收口：要接着做请「沿用范围建新目标」。', 409)
    }
    if (!['active', 'blocked'].includes(String(goal.state ?? ''))) {
      throw commandFailure('KERNEL_COMPAT_GOAL_ACTION_BLOCKED', `目标当前是 ${goal.state}，只有进行中或受阻的目标能恢复。`, 409)
    }
    if (goal.stopped !== true) return { ok: true, goal, unchanged: true }
    const holder = goal.mode === 'loop'
      ? goalsDoc.goals.find(other => other !== goal && other?.repo === goal.repo && other?.state === 'active'
        && other?.mode === 'loop' && other?.stopped !== true)
      : null
    goal.stopped = false
    delete goal.blockNotifiedAt
    delete goal.blockNotifiedReason
    delete goal.blockNotifyAttemptAt
    goal.updatedAt = at
    if (holder) {
      goal.state = 'queued'
      goal.phase = ''
      pushGoalActivity(goal, { at, kind: 'resume-queued',
        text: `同仓已有 ${holder.id} 在收敛：已排到它之后，它结束后自动开始` })
    } else {
      pushGoalActivity(goal, { at, kind: 'resume',
        text: '已恢复：接着上一轮继续；之前被叫停的工单保持停止，需要的话去队列重跑' })
    }
    await writeRuntimeJson(store, 'goals.json', goalsDoc)
    return { ok: true, goal }
  }

  if (action === 'goal.close') {
    if (String(goal.state ?? '') === 'done') return { ok: true, goal, unchanged: true }
    goal.state = 'done'
    goal.stopped = false
    goal.updatedAt = at
    pushGoalActivity(goal, { at, kind: 'close', text: '目标已关闭' })
    await writeRuntimeJson(store, 'goals.json', goalsDoc)
    return { ok: true, goal }
  }

  if (action === 'goal.cancel') {
    if (String(goal.state ?? '') !== 'queued') {
      throw commandFailure('KERNEL_COMPAT_GOAL_ACTION_BLOCKED', '只有排队中的目标可以取消；进行中的目标请先停止', 409)
    }
    goalsDoc.goals = goalsDoc.goals.filter(item => item !== goal)
    await writeRuntimeJson(store, 'goals.json', goalsDoc)
    return { ok: true, goal: null, id }
  }

  if (action === 'goal.range') {
    if (goal.workflowRef && body.maxRounds !== undefined) {
      const ledger = await readLedger()
      const adapters = legacyRoundStores(store, goalsDoc, ledger)
      const context = await legacyRoundFacts(store, goal)
      const trusted = options.actor && typeof options.actor === 'object' && typeof options.actor.id === 'string'
        ? { kind: 'peer', id: options.actor.id, source: 'legacy-peer' } : compatActorOf()
      const input = { ...body, actor: trusted }
      let applied = false
      const receiptResult = record => ({ record, receipt: roundReceiptOf(record) })
      const reconcile = async existing => {
        const pending = await readRoundJournal(adapters.workflow)
        if (pending || ledger.budget.roundAdjustmentPending) {
          if ((pending?.requestId ?? ledger.budget.roundAdjustmentPending?.requestId) !== existing.requestKey) {
            throw roundError('workflow.round-adjustment-pending', '另一轮次事务待核对：须重放它的原请求')
          }
          if (applied) return { status: 'pending' }
          return { status: 'committed', result: await recoverRoundAdjustment({ goals: adapters.goals,
            store: adapters.workflow, ...context }) }
        }
        const record = await adapters.workflow.getRecord(roundRecordId(existing.requestKey))
        const ref = ledger.recordRefs.find(entry => entry.id === record?.id)
        if (!record && !ref) return { status: 'absent' }
        if (!record || !ref || !legacyRecordRefMatches(ref, record)
          || Number(adapters.goals.get(id).roundBudgetRevision ?? 0) < record.budgetRevision) {
          throw roundError('workflow.round-adjustment-pending', '轮次审计原件或目标预算不可核对')
        }
        return { status: 'committed', result: receiptResult(record) }
      }
      const result = await guardDecision({ stateDir: stateRoot, goalId: id, action: 'goal.range',
        requestKey: body.requestId, payload: input, trustedIdentityFields: ['actor'],
        apply: async () => {
          applied = true
          if (await readRoundJournal(adapters.workflow) || ledger.budget.roundAdjustmentPending) {
            throw roundError('workflow.round-adjustment-pending', '原轮次事务待核对：不能覆盖或换键重试', true)
          }
          const journal = prepareRoundAdjustment({ ...context, state: ledger, input, now: at })
          await writeRoundJournal(adapters.workflow, journal)
          return recoverRoundAdjustment({ goals: adapters.goals, store: adapters.workflow, ...context })
        }, reconcile, replayCommitted: true,
        replay: async existing => {
          const resolved = await reconcile(existing)
          if (resolved.status !== 'committed') throw roundError('workflow.round-adjustment-pending', '轮次回执不可核对')
          return resolved.result
        },
      })
      return { ok: true, goal: adapters.goals.get(id), workflow: ledger, ...result }
    }
    if (String(goal.state ?? '') === 'done') {
      throw commandFailure('KERNEL_COMPAT_GOAL_ACTION_BLOCKED', '目标已收口：范围调整要开新目标，不能改这份台账。', 409)
    }
    const changes = []
    if (body.scope !== undefined) {
      goal.scope = normalizeLegacyScope(body.scope)
      const named = goal.scope.map(entry => [entry.uc, ...(entry.acIds ?? [])].filter(Boolean).join(' ')).join('、')
      changes.push(`范围 ${named || '整张规格'}`)
    }
    if (typeof body.env === 'string' && body.env.trim() && body.env.trim() !== goal.env) {
      goal.env = body.env.trim()
      changes.push(`环境 ${goal.env}`)
    }
    if ((body.mode === 'loop' || body.mode === 'delivery') && body.mode !== goal.mode) {
      if (body.mode === 'loop' && !(Array.isArray(goal.specs?.acIds) && goal.specs.acIds.length)) {
        throw commandFailure('KERNEL_COMPAT_WRITE_INVALID',
          '仓库里还没有可解析的 AC 表：内核兼容层不探测仓库规格，保持交付型目标', 400)
      }
      goal.mode = body.mode
      changes.push(body.mode === 'loop' ? '改为收敛目标' : '改为交付目标')
    }
    if (body.maxRounds !== undefined) {
      goal.maxRounds = boundedLegacyInt(body.maxRounds, goal.maxRounds, 1, 20)
      changes.push(`轮次上限 ${goal.maxRounds}`)
    }
    if (body.maxTickets !== undefined) {
      goal.maxTickets = boundedLegacyInt(body.maxTickets, goal.maxTickets, 1, 30)
      changes.push(`工单上限 ${goal.maxTickets}`)
    }
    goal.policy = { ...(isObject(goal.policy) ? goal.policy : {}), mode: goal.mode, maxRounds: goal.maxRounds,
      maxTickets: goal.maxTickets }
    const resumed = goal.stopped === true
    const holder = resumed
      ? goalsDoc.goals.find(other => other !== goal && other?.repo === goal.repo && other?.state === 'active'
        && other?.mode === 'loop' && other?.stopped !== true)
      : null
    if (resumed) {
      goal.stopped = false
      delete goal.blockNotifiedAt
      delete goal.blockNotifiedReason
      delete goal.blockNotifyAttemptAt
    }
    goal.updatedAt = at
    const summary = changes.length ? `已调整：${changes.join('；')}` : '范围已调整'
    pushGoalActivity(goal, { at, kind: 'range', text: summary.length > 160 ? `${summary.slice(0, 159)}…` : summary })
    if (resumed && goal.mode === 'loop' && holder) {
      goal.state = 'queued'
      goal.phase = ''
      pushGoalActivity(goal, { at, kind: 'resume-queued',
        text: `同仓已有 ${holder.id} 在收敛：已排到它之后，它结束后自动开始` })
    } else if (resumed) {
      pushGoalActivity(goal, { at, kind: 'resume',
        text: '已按新范围恢复：接着上一轮继续；之前被叫停的工单保持停止，需要的话去队列重跑' })
    }
    await writeRuntimeJson(store, 'goals.json', goalsDoc)
    return { ok: true, goal }
  }

  if (action === 'goal.notify') {
    if (String(goal.state ?? '') === 'done') {
      throw commandFailure('KERNEL_COMPAT_GOAL_ACTION_BLOCKED', '目标已收口：不能再修改通知群。', 409)
    }
    if (body.chatId !== undefined && body.chatId !== null && typeof body.chatId !== 'string') {
      throw commandFailure('KERNEL_COMPAT_WRITE_INVALID', 'chatId 必须是字符串', 400)
    }
    const config = loadLiveConfig(runtimeStateDir(store)).config
    const octo = isObject(config?.octo) ? config.octo : {}
    const watch = Array.isArray(octo.watchChatIds) ? octo.watchChatIds.filter(item => typeof item === 'string' && item) : []
    const chatRepos = isObject(octo.chatRepos) ? octo.chatRepos : {}
    const next = typeof body.chatId === 'string' ? body.chatId.trim() : ''
    if (next) {
      const allowed = watch.includes(next) || Object.hasOwn(chatRepos, next)
      if (!allowed) {
        throw commandFailure('KERNEL_COMPAT_WRITE_INVALID', `通知群 ${next} 不在允许通知的群列表中`, 400)
      }
      const mapped = Object.hasOwn(chatRepos, next) ? String(chatRepos[next] ?? '') : ''
      if (mapped && mapped !== String(goal.repo ?? '')) {
        throw commandFailure('KERNEL_COMPAT_WRITE_INVALID',
          `通知群 ${next} 绑定的仓库 ${mapped} 与目标仓库 ${goal.repo} 不一致`, 400)
      }
    }
    const before = typeof goal.chatId === 'string' ? goal.chatId : ''
    if (before === next) return { ok: true, goal, unchanged: true }
    if (next) goal.chatId = next
    else delete goal.chatId
    goal.updatedAt = at
    pushGoalActivity(goal, { at, kind: 'notify',
      text: next ? `已绑定通知群：${next}` : '已清除通知群：本目标不再发送群通知',
      textI18n: next ? { code: 'goals.activity.notify-bound', values: { chatId: next } }
        : { code: 'goals.activity.notify-cleared' } })
    await writeRuntimeJson(store, 'goals.json', goalsDoc)
    return { ok: true, goal }
  }

  if (action === 'ac.request-evidence') {
    requireGoalWorkflow(goal)
    const acId = textOf(body.acId)
    if (!acId) throw commandFailure('KERNEL_COMPAT_WRITE_INVALID', 'acId 不能为空', 400)
    if (typeof body.note !== 'string' || !body.note.trim()) {
      throw commandFailure('KERNEL_COMPAT_WRITE_INVALID', '补证说明不能为空', 400)
    }
    const note = body.note.trim()
    if (note.length > 1000) throw commandFailure('KERNEL_COMPAT_WRITE_INVALID', '补证说明不能超过 1000 个字符', 400)
    const requestKey = requestKeyOf(body.requestId, { required: true })
    const ledger = await readLedger()
    const contract = isObject(ledger.contract) ? ledger.contract : null
    if (!contract) throw commandFailure('KERNEL_COMPAT_GOAL_ACTION_BLOCKED', '目标还没有工作流契约', 409)
    if (String(goal.state ?? '') === 'done' || ledger.status === 'completed') {
      throw commandFailure('KERNEL_COMPAT_GOAL_ACTION_BLOCKED', '目标已完成或已收口：不能再请求补证。', 409)
    }
    if (body.expectedRevision === undefined || body.expectedRevision === null || typeof body.expectedRevision === 'boolean'
      || !Number.isFinite(Number(body.expectedRevision)) || Number(body.expectedRevision) !== Number(contract.revision)) {
      throw commandFailure('KERNEL_COMPAT_GOAL_ACTION_BLOCKED',
        `契约修订已变（当前 r${contract.revision}）：请刷新后再请求补证`, 409)
    }
    if (body.expectedTarget === undefined || body.expectedTarget === null
      || String(body.expectedTarget) !== String(contract.target ?? '')) {
      throw commandFailure('KERNEL_COMPAT_GOAL_ACTION_BLOCKED', '被测版本已变：请刷新后再请求补证', 409)
    }
    const entry = (Array.isArray(contract.acs) ? contract.acs : [])
      .find(ac => String(ac.id).toUpperCase() === acId.toUpperCase())
    if (!entry) {
      throw commandFailure('KERNEL_LEGACY_GOAL_AC_UNKNOWN', `未知 AC：${acId}（不在这个目标的契约范围内）`, 404)
    }
    const actor = compatActorOf()
    const content = {
      acId: entry.id, note, contractRevision: Number(contract.revision),
      specDigest: String(contract.specDigest ?? ''), target: String(contract.target ?? ''),
      actor, requestId: requestKey,
    }
    const recordIdFor = `evr_${legacyHashOf(requestKey).slice(0, 32)}`
    const existing = await readLegacyRecord({ stateRoot, goalId: id, id: recordIdFor })
    if (existing) {
      if (comparableRecord(existing) !== comparableRecord(content)) {
        throw commandFailure('KERNEL_LEGACY_RECORD_CONFLICT', `requestId ${requestKey} 已经用在不同的补证请求上`, 409)
      }
      return { ok: true, goal, workflow: ledger, receipt: { ...existing, goalId: id, replayed: true }, replayed: true }
    }
    const { record } = await appendLegacyRecord({ stateRoot, goalId: id, ledger,
      record: { id: recordIdFor, kind: 'evidence-request', at, ...content } })
    ledger.updatedAt = at
    await writeLedger(ledger)
    return { ok: true, goal, workflow: ledger, receipt: { ...record, goalId: id, replayed: false }, replayed: false }
  }

  if (action === 'workflow.confirm') {
    requireGoalWorkflow(goal)
    assertWorkflowMovable(goal)
    const ledger = await readLedger()
    const contract = isObject(ledger.contract) ? ledger.contract : null
    if (!contract) throw commandFailure('KERNEL_COMPAT_GOAL_ACTION_BLOCKED', '目标还没有工作流契约', 409)
    assertExpected(contract)
    const target = typeof body.target === 'string' ? body.target.trim() : ''
    if (!target) throw commandFailure('KERNEL_COMPAT_WRITE_INVALID', '确认时要写明目标版本（提交 SHA 或部署标识）', 400)
    if (body.environment !== undefined && body.environment !== null && typeof body.environment !== 'string') {
      throw commandFailure('KERNEL_COMPAT_WRITE_INVALID', 'environment 必须是字符串', 400)
    }
    const environment = typeof body.environment === 'string' && body.environment.trim()
      ? body.environment.trim() : String(contract.environment ?? goal.env ?? '').trim()
    const rebind = String(contract.target ?? '') !== '' && String(contract.target) !== target
    const envChanged = String(contract.environment ?? '') !== '' && String(contract.environment) !== environment
    const revision = rebind || envChanged ? Number(contract.revision) + 1 : Number(contract.revision)
    const config = loadLiveConfig(stateRoot).config
    const repo = (Array.isArray(config.repos) ? config.repos : [])
      .find(item => isObject(item) && item.id === goal.repo)
    const endpoint = repo ? declaredEndpointOf(goal.workflowRef?.template, repo) : undefined
    const authority = repo ? workflowAuthorityOf({ workflow: repo.workflow }) : undefined
    const actor = compatActorOf()
    const decisionId = recordId('dec')
    await appendLegacyRecord({ stateRoot, goalId: id, ledger, record: {
      id: decisionId, kind: 'decision', decision: 'confirm', contractRevision: revision,
      target, environment, specDigest: String(contract.specDigest ?? ''), actor, at,
      ...(endpoint ? { endpoint } : {}),
      ...(authority ? { authorityDigest: authority.policyDigest } : {}),
    } })
    ledger.contract = { ...contract, revision, target, environment,
      confirmedAt: at, confirmationRef: decisionId, confirmedBy: actor,
      ...(endpoint ? { endpoint } : {}),
      ...(authority ? { authority } : {}) }
    ledger.updatedAt = at
    await writeLedger(ledger)
    if (Number(goal.workflowRef?.contractRevision ?? 0) !== revision) {
      goal.workflowRef = { ...goal.workflowRef, contractRevision: revision }
      goal.updatedAt = at
      await writeRuntimeJson(store, 'goals.json', goalsDoc)
    }
    return { ok: true, goal, workflow: ledger }
  }

  if (action === 'workflow.decide') {
    requireGoalWorkflow(goal)
    assertWorkflowMovable(goal)
    const ledger = await readLedger()
    const contract = isObject(ledger.contract) ? ledger.contract : null
    if (!contract) throw commandFailure('KERNEL_COMPAT_GOAL_ACTION_BLOCKED', '目标还没有工作流契约', 409)
    assertExpected(contract)
    const config = loadLiveConfig(stateRoot).config
    const repo = (Array.isArray(config.repos) ? config.repos : [])
      .find(item => isObject(item) && item.id === goal.repo)
    const nonWaivable = repo?.workflow?.nonWaivable ?? []
    const actor = compatActorOf()
    const check = validateException({ acId: body.acId, reason: body.reason, actor }, contract, { nonWaivable })
    if (!check.ok) {
      throw commandFailure('KERNEL_COMPAT_GOAL_ACTION_BLOCKED',
        `不能接受这个例外：${check.errors.map(error => error.message).join('；')}`, 409)
    }
    const evaluated = await evaluateLegacyVerification({ stateRoot, goalId: id, ledger })
    if (evaluated.problem) {
      throw commandFailure('KERNEL_COMPAT_GOAL_ACTION_BLOCKED', `验证台账还不可读：${evaluated.problem}`, 409)
    }
    const acId = String(body.acId ?? '').trim().toUpperCase()
    const failure = evaluated.evaluation.results.find(ac => String(ac.acId).toUpperCase() === acId)
    if (!failure || failure.state !== 'failed' || failure.validity !== 'current' || !failure.failureDigest) {
      throw commandFailure('KERNEL_COMPAT_GOAL_ACTION_BLOCKED', '当前没有可接受例外的有效失败：请刷新验证记录', 409)
    }
    if (!body.expectedFailureDigest || body.expectedFailureDigest !== failure.failureDigest) {
      throw commandFailure('KERNEL_COMPAT_GOAL_ACTION_BLOCKED',
        '失败记录已变或缺少准确失败身份：请刷新后重新审阅并接受例外', 409)
    }
    const entry = (Array.isArray(contract.acs) ? contract.acs : [])
      .find(ac => String(ac.id).toUpperCase() === acId)
    const { record } = await appendLegacyRecord({ stateRoot, goalId: id, ledger, record: {
      id: recordId('exc'), kind: 'exception', acId: entry.id, acDigest: entry.digest,
      contractRevision: Number(contract.revision), specDigest: String(contract.specDigest ?? ''),
      target: String(contract.target ?? ''), environment: String(contract.environment ?? goal.env ?? ''),
      failureDigest: failure.failureDigest, attempt: failure.attempt,
      reason: String(body.reason).trim().slice(0, 1000), actor, at,
    } })
    ledger.updatedAt = at
    await writeLedger(ledger)
    return { ok: true, goal, record, workflow: ledger }
  }

  if (action === 'workflow.accept') {
    requireGoalWorkflow(goal)
    if (body.note === undefined || typeof body.note !== 'string' || !body.note.trim()) {
      throw commandFailure('KERNEL_COMPAT_WRITE_INVALID', '签收须带实际核对说明（note）', 400)
    }
    if (body.expectedRevision === undefined || body.expectedRevision === null
      || (typeof body.expectedRevision !== 'number' && typeof body.expectedRevision !== 'string')
      || (typeof body.expectedRevision === 'string' && !body.expectedRevision.trim())
      || !Number.isFinite(Number(body.expectedRevision))) {
      throw commandFailure('KERNEL_COMPAT_WRITE_INVALID', 'expectedRevision 必须是数字', 400)
    }
    if (typeof body.expectedTarget !== 'string' || !body.expectedTarget.trim()) {
      throw commandFailure('KERNEL_COMPAT_WRITE_INVALID', 'expectedTarget 不能为空', 400)
    }
    if (typeof body.expectedAcceptanceDigest !== 'string' || !body.expectedAcceptanceDigest.trim()) {
      throw commandFailure('KERNEL_COMPAT_WRITE_INVALID', 'expectedAcceptanceDigest 不能为空', 400)
    }
    const requestKey = requestKeyOf(body.requestId, { required: true })
    const note = body.note.trim().slice(0, 2000)
    const expectedRevision = Number(body.expectedRevision)
    const expectedTarget = body.expectedTarget.trim()
    const expectedDigest = body.expectedAcceptanceDigest.trim()
    const actorValue = legacyOperatorOf(options.actor)
    const ledger = await readLedger()
    const contract = isObject(ledger.contract) ? ledger.contract : null
    const decisionId = `accept-${legacyHashOf(requestKey).slice(0, 32)}`
    const request = { expectedRevision, expectedTarget, expectedAcceptanceDigest: expectedDigest, note, actor: actorValue }
    const decisionRefsOf = () => (Array.isArray(ledger.recordRefs) ? ledger.recordRefs : [])
      .filter(ref => isObject(ref) && ref.id === decisionId)
    let existing
    try { existing = await readLegacyRecord({ stateRoot, goalId: id, id: decisionId }) }
    catch {
      throw commandFailure('KERNEL_LEGACY_RECORD_CORRUPT', `签收决定原件无法解析：${decisionId}，待核对`, 409)
    }
    const decisionRefs = decisionRefsOf()
    if (decisionRefs.length > 1) {
      throw commandFailure('KERNEL_LEGACY_RECORD_CORRUPT', `签收决定 ${decisionId} 的索引重复：待核对`, 409)
    }
    if (existing) {
      if (existing.kind !== 'decision' || existing.decision !== 'accept'
        || canonicalJson(existing.request ?? {}) !== canonicalJson(request)) {
        throw commandFailure('KERNEL_LEGACY_RECORD_CONFLICT', `requestId ${requestKey} 已用于不同签收内容`, 409)
      }
      if (decisionRefs.length === 1 && !legacyRecordRefMatches(decisionRefs[0], existing)) {
        throw commandFailure('KERNEL_LEGACY_RECORD_CORRUPT', `签收决定 ${decisionId} 的索引缺失或与原件不符：待核对`, 409)
      }
      if (existing.acceptanceDigest !== expectedDigest || String(existing.target ?? '') !== expectedTarget
        || Number(existing.contractRevision) !== expectedRevision
        || canonicalJson(existing.actor ?? null) !== canonicalJson(actorValue)) {
        throw commandFailure('KERNEL_LEGACY_RECORD_CONFLICT', `requestId ${requestKey} 已用于不同的签收快照`, 409)
      }
    } else if (decisionRefs.length) {
      throw commandFailure('KERNEL_LEGACY_RECORD_CORRUPT', `签收决定 ${decisionId} 有索引但原件缺失：恢复原件后重新核对`, 409)
    }
    const acceptNodeOf = nodes => (Array.isArray(nodes) ? nodes : [])
      .find(node => isObject(node) && (node.taskRole ?? node.id) === 'accept' && node.kind === 'human')
    const acceptNode = acceptNodeOf(ledger.nodes)
    const receiptOf = (record, replayed) => ({
      ...record, goalId: id, recordId: decisionId, decisionRef: decisionId,
      endpoint: 'report-delivered', replayed,
    })
    if (existing && ledger.status === 'completed' && acceptNode?.decisionRefs?.includes(decisionId)) {
      let problem = ''
      const applied = ledger.acceptance
      let appliedDigest = ''
      if (decisionRefs.length !== 1 || !legacyRecordRefMatches(decisionRefs[0], existing)) {
        problem = '缺少签收回执索引或固定摘要不符'
      } else if (ledger.endpoint !== 'report-delivered' || !isObject(applied) || applied.decisionRef !== decisionId) {
        problem = '台账终点与签收回执不一致'
      } else {
        appliedDigest = String(applied.acceptanceDigest ?? '')
        if (!appliedDigest || existing.acceptanceDigest !== appliedDigest
          || existing.request?.expectedAcceptanceDigest !== appliedDigest
          || String(existing.target ?? '') !== String(contract?.target ?? '')
          || Number(existing.contractRevision) !== Number(contract?.revision)
          || existing.request?.expectedTarget !== String(contract?.target ?? '')
          || Number(existing.request?.expectedRevision) !== Number(contract?.revision)
          || canonicalJson(applied.actor) !== canonicalJson(existing.actor)
          || canonicalJson(existing.request?.actor) !== canonicalJson(existing.actor)
          || applied.at !== existing.at) {
          problem = '签收回执的人员、时间或候选绑定不一致'
        } else if (acceptNode.status !== 'succeeded' || acceptNode.outputDigest !== appliedDigest
          || acceptNode.outputs?.acceptanceDigest !== appliedDigest
          || acceptNode.outputs?.decisionRef !== decisionId
          || acceptNode.outputs?.endpoint !== 'report-delivered') {
          problem = '签收节点与决定原件不一致'
        }
      }
      if (!problem && contract) {
        try {
          const scene = await loadLegacyEvidenceScene({ stateRoot, goalId: id, ledger, contract })
          assertLegacyEvidenceRefs(ledger, scene.evidence)
          if (acceptanceSnapshotOf(contract, ledger.recordRefs) !== appliedDigest
            || scene.snapshotDigest !== appliedDigest) {
            problem = '签收后的契约或证据快照与原件不一致'
          }
        } catch (error) {
          problem = error instanceof Error ? error.message : String(error)
        }
      } else if (!problem) {
        problem = '契约缺失，无法核对签收回执'
      }
      if (problem) throw commandFailure('KERNEL_LEGACY_RECORD_CORRUPT', `签收决定原件待核对：${problem}`, 409)
      if (markLegacyGoalAccepted(goal, at)) await writeRuntimeJson(store, 'goals.json', goalsDoc)
      return { ok: true, goal, record: existing, receipt: receiptOf(existing, true),
        replayed: true, workflow: ledger }
    }
    if (String(goal.state ?? '') === 'done' || goal.stopped === true || String(goal.state ?? '') === 'queued') {
      throw commandFailure('KERNEL_COMPAT_GOAL_ACTION_BLOCKED', '目标已收口、停止或仍在排队：不能签收', 409)
    }
    if (String(ledger.template?.id ?? '') !== 'validation-only' || !acceptNode) {
      throw commandFailure('KERNEL_COMPAT_GOAL_ACTION_BLOCKED', '此签收入口只适用于默认验证工作流', 409)
    }
    if (!contract || !contract.confirmedAt || !String(contract.target ?? '').trim()) {
      throw commandFailure('KERNEL_COMPAT_GOAL_ACTION_BLOCKED', '先确认被测候选版本', 409)
    }
    if (expectedRevision !== Number(contract.revision) || expectedTarget !== String(contract.target ?? '')) {
      throw commandFailure('KERNEL_COMPAT_GOAL_ACTION_BLOCKED', '契约或候选已变：请刷新后重新审阅', 409)
    }
    const assertUpstream = () => {
      const nodes = Array.isArray(ledger.nodes) ? ledger.nodes : []
      const pendingOther = nodes.some(node => isObject(node) && node.id !== acceptNode.id && node.status !== 'succeeded')
      const pendingDeps = (Array.isArray(acceptNode.dependsOn) ? acceptNode.dependsOn : [])
        .some(dep => nodes.find(node => node?.id === dep)?.status !== 'succeeded')
      if (pendingOther || pendingDeps) {
        throw commandFailure('KERNEL_COMPAT_GOAL_ACTION_BLOCKED', '上游证据检查尚未完成：不能签收', 409)
      }
    }
    const specDrift = Boolean(ledger.specDrift) || Boolean(contract.specDigest && goal.specs?.digest
      && String(goal.specs.digest) !== String(contract.specDigest))
    if (specDrift) throw commandFailure('KERNEL_COMPAT_GOAL_ACTION_BLOCKED', '规格已变：不能沿用旧证据签收', 409)
    const scene = await loadLegacyEvidenceScene({ stateRoot, goalId: id, ledger, contract })
    assertLegacyEvidenceRefs(ledger, scene.evidence)
    if (expectedDigest !== scene.snapshotDigest) {
      throw commandFailure('KERNEL_COMPAT_GOAL_ACTION_BLOCKED', '验证证据已变：请刷新后重新审阅并签收', 409)
    }
    const evaluation = evaluateAcs({ contract, records: scene.listed.verification,
      exceptions: scene.listed.exception, target: String(contract.target ?? ''),
      evidenceAvailable: legacyEvidenceAvailableOf(stateRoot) })
    if (!['passed', 'accepted-with-exceptions'].includes(evaluation.outcome)) {
      throw commandFailure('KERNEL_COMPAT_GOAL_ACTION_BLOCKED', '验证证据尚未收口或规格已变：不能签收', 409)
    }
    const config = loadLiveConfig(stateRoot).config
    const repo = (Array.isArray(config.repos) ? config.repos : [])
      .find(item => isObject(item) && item.id === (goal.repo ?? goal.repoId))
    const hard = new Set((Array.isArray(repo?.workflow?.nonWaivable) ? repo.workflow.nonWaivable : [])
      .map(value => String(value).toUpperCase()))
    if (evaluation.results.some(result => result.excepted === true && hard.has(String(result.acId).toUpperCase()))) {
      throw commandFailure('KERNEL_COMPAT_GOAL_ACTION_BLOCKED', '当前硬规则不可豁免：不能沿用旧例外签收', 409)
    }
    assertUpstream()
    let record
    if (existing) {
      record = existing
      indexLegacyRecord(ledger, existing)
    } else {
      const stored = await appendLegacyRecord({ stateRoot, goalId: id, ledger, record: {
        id: decisionId, kind: 'decision', decision: 'accept', request, actor: actorValue,
        target: String(contract.target), contractRevision: Number(contract.revision),
        acceptanceDigest: scene.snapshotDigest, at,
      } })
      record = stored.record
    }
    let freshDecision
    try { freshDecision = await readLegacyRecord({ stateRoot, goalId: id, id: decisionId }) }
    catch {
      throw commandFailure('KERNEL_LEGACY_RECORD_CORRUPT', '签收决定原件无法解析：签收未生效', 409)
    }
    if (!freshDecision || recordDigest(freshDecision) !== recordDigest(record)) {
      throw commandFailure('KERNEL_LEGACY_RECORD_CORRUPT', '签收决定原件已变或缺失：签收未生效', 409)
    }
    const freshRefs = (Array.isArray(ledger.recordRefs) ? ledger.recordRefs : [])
      .filter(ref => isObject(ref) && ref.id === decisionId)
    if (freshRefs.length !== 1 || !legacyRecordRefMatches(freshRefs[0], freshDecision)) {
      throw commandFailure('KERNEL_LEGACY_RECORD_CORRUPT', '签收决定原件与固定摘要不符：签收未生效', 409)
    }
    let fresh
    try { fresh = await loadLegacyEvidenceScene({ stateRoot, goalId: id, ledger, contract }) }
    catch {
      throw commandFailure('KERNEL_COMPAT_GOAL_ACTION_BLOCKED',
        '验证原件缺失、不可读或与固定摘要不符：签收未生效', 409)
    }
    assertLegacyEvidenceRefs(ledger, fresh.evidence)
    if (fresh.snapshotDigest !== scene.snapshotDigest
      || acceptanceSnapshotOf(contract, ledger.recordRefs) !== scene.snapshotDigest) {
      throw commandFailure('KERNEL_COMPAT_GOAL_ACTION_BLOCKED', '验证证据原件已变：签收未生效', 409)
    }
    const freshEvaluation = evaluateAcs({ contract, records: fresh.listed.verification,
      exceptions: fresh.listed.exception, target: String(contract.target ?? ''),
      evidenceAvailable: legacyEvidenceAvailableOf(stateRoot) })
    if (!['passed', 'accepted-with-exceptions'].includes(freshEvaluation.outcome)) {
      throw commandFailure('KERNEL_COMPAT_GOAL_ACTION_BLOCKED', '证据不可读或结论已失效：签收未生效', 409)
    }
    if (freshEvaluation.results.some(result => result.excepted === true && hard.has(String(result.acId).toUpperCase()))) {
      throw commandFailure('KERNEL_COMPAT_GOAL_ACTION_BLOCKED', '当前硬规则不可豁免：不能沿用旧例外签收', 409)
    }
    assertUpstream()
    Object.assign(acceptNode, {
      status: 'succeeded', outputDigest: scene.snapshotDigest, decisionRefs: [decisionId], lastError: null,
      outputs: { endpoint: 'report-delivered', acceptanceDigest: scene.snapshotDigest, decisionRef: decisionId },
      summary: note,
    })
    ledger.status = 'completed'
    ledger.endpoint = 'report-delivered'
    ledger.outcome = freshEvaluation.outcome
    ledger.acceptance = { decisionRef: decisionId, acceptanceDigest: scene.snapshotDigest,
      actor: actorValue, at: record.at }
    ledger.updatedAt = at
    await writeLedger(ledger)
    if (markLegacyGoalAccepted(goal, at)) await writeRuntimeJson(store, 'goals.json', goalsDoc)
    return { ok: true, goal, record, receipt: receiptOf(record, false), replayed: false, workflow: ledger }
  }

  if (action === 'workflow.validation.import') {
    requireGoalWorkflow(goal)
    if (body.records !== undefined && body.records !== null && !Array.isArray(body.records)) {
      throw commandFailure('KERNEL_COMPAT_WRITE_INVALID', 'records 必须是数组', 400)
    }
    if (body.inputs !== undefined && body.inputs !== null && !Array.isArray(body.inputs)) {
      throw commandFailure('KERNEL_COMPAT_WRITE_INVALID', 'inputs 必须是数组', 400)
    }
    if (body.attempt !== undefined && body.attempt !== null && typeof body.attempt !== 'string') {
      throw commandFailure('KERNEL_COMPAT_WRITE_INVALID', 'attempt 必须是字符串', 400)
    }
    if (body.environment !== undefined && body.environment !== null && typeof body.environment !== 'string') {
      throw commandFailure('KERNEL_COMPAT_WRITE_INVALID', 'environment 必须是字符串', 400)
    }
    const rawList = Array.isArray(body.records) ? body.records : Array.isArray(body.inputs) ? body.inputs : []
    if (!rawList.length) throw commandFailure('KERNEL_COMPAT_WRITE_INVALID', '没有可导入的验证记录', 400)
    const requestKey = body.requestId === undefined || body.requestId === null
      ? '' : requestKeyOf(body.requestId)
    const actorValue = legacyOperatorOf(options.actor)
    const ledger = await readLedger()
    const contract = isObject(ledger.contract) ? ledger.contract : null
    if (!contract) throw commandFailure('KERNEL_COMPAT_GOAL_ACTION_BLOCKED', '目标还没有工作流契约', 409)
    if (!contract.confirmedAt || !String(contract.target ?? '').trim()) {
      throw commandFailure('KERNEL_COMPAT_GOAL_ACTION_BLOCKED',
        '还没有确认目标版本：先确认要验证哪个提交/部署', 409)
    }
    assertWorkflowMovable(goal)
    if (ledger.status === 'completed') {
      throw commandFailure('KERNEL_COMPAT_GOAL_ACTION_BLOCKED', '工作流已完成签收：不能再导入验证记录', 409)
    }
    const specDrift = Boolean(ledger.specDrift) || Boolean(contract.specDigest && goal.specs?.digest
      && String(goal.specs.digest) !== String(contract.specDigest))
    if (specDrift) {
      throw commandFailure('KERNEL_COMPAT_GOAL_ACTION_BLOCKED', '规格已变：不能导入旧契约的验证记录', 409)
    }
    const errors = []
    const reject = (index, field, message) => errors.push({ index, field, message })
    const entries = []
    rawList.forEach((input, index) => {
      if (!isObject(input)) { reject(index, 'record', '验证记录必须是对象'); return }
      if (input.id !== undefined && input.id !== null) {
        if (typeof input.id !== 'string' || !/^[A-Za-z0-9._-]{1,80}$/.test(input.id.trim())) {
          reject(index, 'id', `记录 id 不合法：${String(input.id)}`)
        }
      }
      if (input.kind !== undefined && input.kind !== null) {
        if (typeof input.kind !== 'string' || input.kind.trim() !== 'verification') {
          reject(index, 'kind', '记录类型 kind 必须是 verification')
        }
      }
      if (input.at !== undefined && input.at !== null) {
        if (typeof input.at !== 'string' || !input.at.trim() || !Number.isFinite(Date.parse(input.at.trim()))) {
          reject(index, 'at', '记录时间 at 必须是非空可解析的时间')
        }
      }
      if (input.attempt !== undefined && input.attempt !== null && typeof input.attempt !== 'string') {
        reject(index, 'attempt', 'attempt 必须是字符串')
      }
      const checkInput = { ...input }
      for (const key of ['id', 'kind', 'at', 'requestId', 'requestIndex']) delete checkInput[key]
      if (typeof checkInput.specDigest !== 'string' || !checkInput.specDigest.trim()) {
        reject(index, 'specDigest', '规格摘要不能为空')
      }
      const report = validateVerification(checkInput, contract, {})
      for (const error of report.errors) reject(index, error.field, error.message)
      entries.push({ index, input, check: report.ok })
    })
    if (errors.length) {
      const detail = errors.map(error => `${error.index === undefined ? '' : `第 ${error.index + 1} 条 `}${error.field}: ${error.message}`).join('；')
      throw Object.assign(commandFailure('KERNEL_COMPAT_WRITE_INVALID',
        `验证记录未通过校验（整批未写入）：${detail}`, 400), { extra: { errors } })
    }
    const cores = entries.map(({ input }) => {
      const acId = String(input.acId ?? '').trim().toUpperCase()
      const entry = (Array.isArray(contract.acs) ? contract.acs : [])
        .find(ac => String(ac?.id ?? '').toUpperCase() === acId)
      const traceRef = typeof input.traceRef === 'string' ? input.traceRef.trim() : ''
      const binding = entry?.evidence === 'UAT' && input.deployment !== undefined
        ? deploymentBindingOf(input.deployment) : null
      const acKind = String(entry?.kind ?? '').trim().toUpperCase()
      return {
        acId,
        ...(['E', 'H', 'INV'].includes(acKind) ? { acKind } : {}),
        ...(traceRef ? { traceRef } : {}),
        ...(binding ? deploymentBindingFields(binding) : {}),
        acDigest: String(input.acDigest ?? '').trim(),
        contractRevision: Number(input.contractRevision),
        specDigest: String(input.specDigest ?? '').trim(),
        target: legacyTargetOf(input.target),
        environment: String(input.environment ?? '').trim(),
        verifier: { kind: String(input.verifier?.kind ?? '').trim(), id: String(input.verifier?.id ?? '').trim() },
        method: String(input.method ?? '').trim(),
        observed: String(input.observed ?? '').trim().slice(0, 4000),
        evidenceRefs: (Array.isArray(input.evidenceRefs) ? input.evidenceRefs : [])
          .map(ref => String(ref ?? '').trim()).filter(Boolean),
        ...(typeof input.evidenceSha256 === 'string' && input.evidenceSha256.trim()
          ? { evidenceSha256: input.evidenceSha256.trim().toLowerCase() } : {}),
        ...(Number.isFinite(Number(input.evidenceBytes)) && Number(input.evidenceBytes) > 0
          ? { evidenceBytes: Number(input.evidenceBytes) } : {}),
        result: String(input.result ?? '').trim(),
      }
    })
    const explicitBatchAttempt = typeof body.attempt === 'string' && body.attempt.trim()
      ? body.attempt.trim() : ''
    const defaultAttempt = explicitBatchAttempt || (requestKey
      ? `req-${requestKey.slice(0, 48)}`
      : (() => {
        const raw = entries.map(({ input }) => input)
        return `imp-${legacyHashOf(canonicalJson(raw)).slice(0, 32)}`
      })())
    const records = entries.map(({ input }, index) => {
      const core = cores[index]
      const providedId = typeof input.id === 'string' && input.id.trim() ? input.id.trim() : ''
      const explicitAttempt = typeof input.attempt === 'string' && input.attempt.trim() ? input.attempt.trim() : ''
      const attempt = explicitAttempt || defaultAttempt
      const contentHash = legacyHashOf(canonicalJson({ ...core, attempt })).slice(0, 32)
      const id = providedId || (requestKey
        ? `req-${legacyHashOf(`${requestKey}:${index}`).slice(0, 32)}`
        : `ver-${contentHash}`)
      const atValue = typeof input.at === 'string' && input.at.trim() ? input.at.trim() : at
      return {
        id, kind: 'verification', at: atValue, ...core, attempt,
        actor: String(actorValue.id ?? 'local-operator'),
        ...(requestKey ? { requestId: requestKey, requestIndex: index } : {}),
      }
    })
    const seenIds = new Set()
    for (const record of records) {
      if (seenIds.has(record.id)) {
        throw commandFailure('KERNEL_COMPAT_WRITE_INVALID', `同一批验证记录 ID 重复：${record.id}`, 400)
      }
      seenIds.add(record.id)
    }
    const comparableRecord = value => {
      const copy = { ...value }
      for (const key of ['id', 'kind', 'at', 'requestId', 'requestIndex', 'actor']) delete copy[key]
      return canonicalJson(copy)
    }
    const scan = await listLegacyRecords({ stateRoot, goalId: id, ledger })
    const batch = requestKey ? legacyRecordBatchOf(ledger, requestKey) : null
    const repairableOrphans = new Set(scan.orphan
      .filter(orphanId => scan.byId.get(orphanId)?.kind === 'verification'))
    const unreadableBlocking = scan.unreadable.filter(recordId => !repairableOrphans.has(recordId))
    if (unreadableBlocking.length) {
      throw commandFailure('KERNEL_LEGACY_RECORD_CORRUPT',
        `验证台账有 ${unreadableBlocking.length} 条原件缺失、不可读或与索引不符：恢复原件后重新导入`, 409)
    }
    const batchOriginals = []
    if (batch) {
      for (const [position, member] of batch.members.entries()) {
        let original
        try { original = await readLegacyRecord({ stateRoot, goalId: id, id: member.id }) }
        catch {
          throw commandFailure('KERNEL_LEGACY_RECORD_CORRUPT',
            `请求 ${requestKey} 的第 ${position + 1} 条验证记录原件无法解析：待核对`, 409)
        }
        if (!original) {
          throw commandFailure('KERNEL_LEGACY_RECORD_CORRUPT',
            `请求 ${requestKey} 的第 ${position + 1} 条验证记录原件缺失：待核对`, 409)
        }
        const expectedRequestId = member.hasOrigin ? member.originRequestId : requestKey
        const expectedRequestIndex = member.hasOrigin ? member.originRequestIndex : position
        const actualRequestId = typeof original.requestId === 'string' ? original.requestId : null
        const actualRequestIndex = Number.isInteger(original.requestIndex) ? original.requestIndex : null
        if (original.kind !== 'verification' || actualRequestId !== expectedRequestId
          || actualRequestIndex !== expectedRequestIndex || recordDigest(original) !== member.digest) {
          throw commandFailure('KERNEL_LEGACY_RECORD_CORRUPT',
            `请求 ${requestKey} 的第 ${position + 1} 条验证记录原件与批次元数据不符：待核对`, 409)
        }
        const refs = (Array.isArray(ledger.recordRefs) ? ledger.recordRefs : [])
          .filter(ref => isObject(ref) && ref.id === member.id)
        if (refs.length > 1) {
          throw commandFailure('KERNEL_LEGACY_RECORD_CORRUPT',
            `验证记录 ${member.id} 的索引重复：待核对`, 409)
        }
        if (refs.length === 1 && !legacyRecordRefMatches(refs[0], original)) {
          throw commandFailure('KERNEL_LEGACY_RECORD_CORRUPT',
            `验证记录 ${member.id} 原件与固定摘要或索引不符：待核对`, 409)
        }
        batchOriginals.push(original)
      }
      const memberIds = new Set(batch.members.map(member => member.id))
      const extra = scan.all.filter(item => item.kind === 'verification'
        && item.requestId === requestKey && !memberIds.has(item.id))
      if (extra.length) {
        throw commandFailure('KERNEL_LEGACY_RECORD_CORRUPT',
          `请求 ${requestKey} 存在批次元数据之外的验证记录：待核对`, 409)
      }
      if (batch.count !== records.length) {
        throw commandFailure('KERNEL_LEGACY_RECORD_CONFLICT',
          `requestId ${requestKey} 已用于包含 ${batch.count} 条记录的验证批次，不能改成 ${records.length} 条`, 409)
      }
      for (const [position, member] of batch.members.entries()) {
        if (member.id !== records[position].id
          || comparableRecord(batchOriginals[position]) !== comparableRecord(records[position])) {
          throw commandFailure('KERNEL_LEGACY_RECORD_CONFLICT',
            `requestId ${requestKey} 已用于不同的验证内容`, 409)
        }
      }
    } else if (requestKey) {
      const existingBatch = scan.all.filter(item => item.kind === 'verification' && item.requestId === requestKey)
      if (existingBatch.length) {
        if (existingBatch.length !== records.length) {
          throw commandFailure('KERNEL_LEGACY_RECORD_CONFLICT',
            `requestId ${requestKey} 已用于包含 ${existingBatch.length} 条记录的验证批次，不能改成 ${records.length} 条`, 409)
        }
        const indexes = new Set()
        for (const item of existingBatch) {
          const index = Number(item.requestIndex)
          if (!Number.isInteger(index) || index < 0 || index >= records.length || indexes.has(index)
            || comparableRecord(item) !== comparableRecord(records[index])) {
            throw commandFailure('KERNEL_LEGACY_RECORD_CONFLICT',
              `requestId ${requestKey} 已用于不同的验证批次`, 409)
          }
          indexes.add(index)
        }
        if (indexes.size !== records.length) {
          throw commandFailure('KERNEL_LEGACY_RECORD_CONFLICT',
            `requestId ${requestKey} 已用于不同的验证批次`, 409)
        }
      }
    }
    const planned = []
    for (const [index, record] of records.entries()) {
      let targetId = record.id
      let existing
      if (requestKey) {
        const matches = scan.all.filter(item => item.kind === 'verification'
          && item.requestId === requestKey && Number(item.requestIndex) === index)
        if (matches.length > 1) {
          throw commandFailure('KERNEL_LEGACY_RECORD_CORRUPT',
            `请求 ${requestKey} 的第 ${index + 1} 条记录存在多个原件：待核对`, 409)
        }
        if (matches.length === 1) {
          if (comparableRecord(matches[0]) !== comparableRecord(record)) {
            throw commandFailure('KERNEL_LEGACY_RECORD_CONFLICT',
              `requestId ${requestKey} 已用于不同的验证内容`, 409)
          }
          targetId = matches[0].id
          existing = matches[0]
        }
      }
      if (!existing) {
        try { existing = await readLegacyRecord({ stateRoot, goalId: id, id: targetId }) }
        catch {
          throw commandFailure('KERNEL_LEGACY_RECORD_CORRUPT',
            `验证记录原件无法解析：${targetId}，待核对`, 409)
        }
      }
      const refs = (Array.isArray(ledger.recordRefs) ? ledger.recordRefs : [])
        .filter(ref => isObject(ref) && ref.id === targetId)
      if (refs.length > 1) {
        throw commandFailure('KERNEL_LEGACY_RECORD_CORRUPT', `验证记录 ${targetId} 的索引重复：待核对`, 409)
      }
      const ref = refs[0]
      if (existing) {
        if (existing.kind !== 'verification') {
          throw commandFailure('KERNEL_LEGACY_RECORD_CONFLICT', `记录 ${targetId} 已存在且类型不同`, 409)
        }
        if (ref && !legacyRecordRefMatches(ref, existing)) {
          throw commandFailure('KERNEL_LEGACY_RECORD_CORRUPT',
            `验证记录 ${targetId} 原件与固定摘要或索引不符：待核对`, 409)
        }
        if (comparableRecord(existing) !== comparableRecord(record)) {
          throw commandFailure('KERNEL_LEGACY_RECORD_CONFLICT', `记录 ${targetId} 已存在且内容不同`, 409)
        }
        planned.push({ record: existing, targetId, created: false, needsIndex: !ref })
      } else {
        if (ref) {
          throw commandFailure('KERNEL_LEGACY_RECORD_CORRUPT',
            `验证记录 ${targetId} 已有索引但原件缺失：恢复原件后重新导入`, 409)
        }
        planned.push({ record, targetId, created: true, needsIndex: true })
      }
    }
    let createdCount = 0
    let reusedCount = 0
    let ledgerChanged = false
    const storedRecords = []
    for (const entry of planned) {
      if (entry.created) {
        await writeLegacyRecordOriginal({ stateRoot, goalId: id, record: entry.record })
        indexLegacyRecord(ledger, entry.record)
        createdCount += 1
        ledgerChanged = true
      } else {
        reusedCount += 1
        if (entry.needsIndex) {
          indexLegacyRecord(ledger, entry.record)
          ledgerChanged = true
        }
      }
      storedRecords.push(entry.record)
    }
    if (requestKey) {
      const desiredBatch = legacyRecordBatchEntry(requestKey, storedRecords)
      const currentBatch = (Array.isArray(ledger.recordBatches) ? ledger.recordBatches : [])
        .find(entry => isObject(entry) && entry.requestId === requestKey)
      if (!currentBatch || canonicalJson(currentBatch) !== canonicalJson(desiredBatch)) {
        indexLegacyRecordBatch(ledger, requestKey, storedRecords)
        ledgerChanged = true
      }
    }
    if (ledgerChanged) {
      ledger.updatedAt = at
      await writeLedger(ledger)
    }
    const refs = storedRecords.map(record => {
      const ref = (Array.isArray(ledger.recordRefs) ? ledger.recordRefs : [])
        .find(item => isObject(item) && item.id === record.id)
      return ref ?? { id: record.id, kind: record.kind, at: record.at, digest: recordDigest(record) }
    })
    return {
      ok: true, goal, workflow: ledger, created: createdCount, reused: reusedCount,
      records: storedRecords, recordRefs: refs, replayed: createdCount === 0,
      unchanged: createdCount === 0,
      receipt: { created: createdCount, reused: reusedCount, records: storedRecords, recordRefs: refs },
    }
  }

  if (action === 'workflow.reconcile-program') {
    requireGoalWorkflow(goal)
    assertWorkflowMovable(goal)
    const slotId = textOf(body.slotId)
    if (!slotId) throw commandFailure('KERNEL_COMPAT_WRITE_INVALID', 'slotId 不能为空', 400)
    if (slotId.length > 200) throw commandFailure('KERNEL_COMPAT_WRITE_INVALID', 'slotId 过长（最多 200 个字符）', 400)
    if (body.outcome !== 'consumed' && body.outcome !== 'released') {
      throw commandFailure('KERNEL_COMPAT_WRITE_INVALID',
        '核对结论只能是 consumed（确认已发生）或 released（确认未发生）', 400)
    }
    if (typeof body.reason !== 'string' || !body.reason.trim()) {
      throw commandFailure('KERNEL_COMPAT_WRITE_INVALID', '核对要写明依据', 400)
    }
    const reasonText = body.reason.trim()
    if (reasonText.length > 500) {
      throw commandFailure('KERNEL_COMPAT_WRITE_INVALID', '核对依据过长（最多 500 个字符）', 400)
    }
    const requestKey = requestKeyOf(body.requestId, { required: true })
    const ledger = await readLedger()
    const contract = isObject(ledger.contract) ? ledger.contract : null
    const budget = isObject(ledger.budget) ? ledger.budget : (ledger.budget = {})
    if (!Array.isArray(budget.reservations)) budget.reservations = []
    const reservation = budget.reservations.find(entry => isObject(entry) && entry.id === slotId)
    if (!reservation || reservation.kind !== 'program') {
      throw commandFailure('KERNEL_LEGACY_PROGRAM_SLOT_UNKNOWN', `目标 ${id} 没有程序活动槽位 ${slotId}`, 404)
    }
    const actorValue = options.actor && typeof options.actor === 'object' && !Array.isArray(options.actor)
      ? { ...options.actor }
      : typeof options.actor === 'string' && options.actor.trim()
        ? { kind: 'operator', id: options.actor.trim() }
        : compatActorOf()
    if (!Object.values(actorValue).some(value => typeof value === 'string' && value.trim())) {
      throw commandFailure('KERNEL_COMPAT_WRITE_INVALID',
        '核对操作者（actor）不能为空：须提供非空字符串或含非空字符串字段的对象', 400)
    }
    const decisionId = `progreconcile-${legacyHashOf(requestKey).slice(0, 32)}`
    const request = { slotId, outcome: body.outcome, reason: reasonText, actor: actorValue }
    const sameRequest = record => record?.kind === 'decision' && record?.decision === 'program-slot-reconcile'
      && canonicalJson(record.request ?? {}) === canonicalJson(request)
    const receiptOf = (record, replayed) => ({
      recordId: record.id, slotId, outcome: record.outcome ?? body.outcome, nodeId: String(record.nodeId ?? ''),
      actor: record.actor ?? actorValue, at: record.at ?? '', reason: record.reason ?? reasonText, replayed,
      slotSnapshot: record.slotSnapshot ?? null, contractRevision: record.contractRevision,
      target: record.target,
    })
    const writeLedger = async () => {
      ledger.updatedAt = at
      await writeRuntimeJson(store, ledgerRel, ledger)
    }
    const ensureIndexed = async record => {
      const ref = (Array.isArray(ledger.recordRefs) ? ledger.recordRefs : [])
        .find(entry => entry && entry.id === decisionId)
      if (ref) {
        if (ref.digest !== recordDigest(record) || (ref.kind && ref.kind !== record.kind)) {
          throw commandFailure('KERNEL_LEGACY_RECORD_CORRUPT', `核对决定 ${decisionId} 的索引摘要不符：待核对`, 409)
        }
        return false
      }
      await appendLegacyRecord({ stateRoot, goalId: id, ledger, record })
      return true
    }
    let existing
    try { existing = await readLegacyRecord({ stateRoot, goalId: id, id: decisionId }) }
    catch { throw commandFailure('KERNEL_LEGACY_RECORD_CORRUPT', `核对决定原件无法解析：${decisionId}`, 409) }
    if (existing && !sameRequest(existing)) {
      throw commandFailure('KERNEL_LEGACY_RECORD_CONFLICT', `requestId ${requestKey} 已用于不同核对内容`, 409)
    }
    if (!existing && (Array.isArray(ledger.recordRefs) ? ledger.recordRefs : [])
      .some(entry => entry && entry.id === decisionId)) {
      throw commandFailure('KERNEL_LEGACY_RECORD_CORRUPT',
        `核对决定 ${decisionId} 有索引但原件缺失：恢复原件后重新核对`, 409)
    }
    if (existing) {
      let changed = await ensureIndexed(existing)
      const reconciledBy = reservation.programReconciliation?.decisionRef
      if (reconciledBy === decisionId) {
        // The decision is already applied to the slot; only a missing index may need repair.
      } else if (reconciledBy) {
        throw commandFailure('KERNEL_COMPAT_GOAL_ACTION_BLOCKED',
          `程序槽位 ${slotId} 已被操作者核对，不能重复核对`, 409)
      } else if (reservation.state === 'unknown') {
        const snapshot = usageSnapshotOf(reservation)
        if (existing.slotSnapshot && canonicalJson(snapshot) !== canonicalJson(existing.slotSnapshot)) {
          throw commandFailure('KERNEL_COMPAT_GOAL_ACTION_BLOCKED',
            `程序槽位 ${slotId} 自原核对决定后已变化：请刷新后重新核对`, 409)
        }
        const applied = reconcileProgramSlotInState(ledger, {
          id: slotId, outcome: existing.outcome === 'released' ? 'released' : 'consumed', decisionRef: decisionId,
          actor: existing.actor ?? actorValue, reason: existing.reason ?? reasonText, at: existing.at ?? at,
          expected: existing.slotSnapshot ?? snapshot,
        })
        if (!applied.ok) {
          throw commandFailure('KERNEL_COMPAT_GOAL_ACTION_BLOCKED',
            `程序槽位 ${slotId} 不能核对：${String(applied.reason)}`, 409)
        }
        changed = true
      }
      if (changed) await writeLedger()
      return { ok: true, goal, record: existing, receipt: receiptOf(existing, true), replayed: true,
        workflow: ledger, budget: ledger.budget }
    }
    if (!contract) throw commandFailure('KERNEL_COMPAT_GOAL_ACTION_BLOCKED', '目标还没有工作流契约', 409)
    const contractRevision = Number(contract.revision ?? contract.contractRevision ?? ledger.revision ?? 1)
    if (body.expectedRevision === undefined || body.expectedRevision === null
      || typeof body.expectedRevision === 'boolean' || !Number.isFinite(Number(body.expectedRevision))
      || Number(body.expectedRevision) !== contractRevision) {
      throw commandFailure('KERNEL_COMPAT_GOAL_ACTION_BLOCKED',
        `契约修订已变（当前 r${contractRevision}）：请刷新后重新核对`, 409)
    }
    if (body.expectedTarget === undefined || body.expectedTarget === null
      || String(body.expectedTarget) !== String(contract.target ?? '')) {
      throw commandFailure('KERNEL_COMPAT_GOAL_ACTION_BLOCKED', '被测版本已变：请刷新后重新核对', 409)
    }
    if (String(goal.state ?? '') === 'done' || goal.stopped === true || String(goal.state ?? '') === 'queued') {
      throw commandFailure('KERNEL_COMPAT_GOAL_ACTION_BLOCKED', '目标已收口、停止或仍在排队：不能核对程序槽位', 409)
    }
    if (['completed', 'stopped', 'blocked'].includes(String(ledger.status ?? ''))) {
      throw commandFailure('KERNEL_COMPAT_GOAL_ACTION_BLOCKED',
        `工作流台账当前 ${String(ledger.status)}，不能核对程序槽位`, 409)
    }
    const slotNodeId = textOf(reservation.nodeId)
    if (slotNodeId) {
      const node = ledger.nodes.find(entry => String(entry?.id) === slotNodeId)
      if (!node) throw commandFailure('KERNEL_COMPAT_GOAL_ACTION_BLOCKED',
        `程序槽位 ${slotId} 的归属节点 ${slotNodeId} 不在台账里`, 409)
      const nodeKind = node.kind ?? node.executorType
      if (nodeKind !== 'program') throw commandFailure('KERNEL_COMPAT_GOAL_ACTION_BLOCKED',
        `程序槽位 ${slotId} 归属的节点 ${slotNodeId} 不是程序节点`, 409)
    }
    if (reservation.programReconciliation) {
      if (reservation.programReconciliation.decisionRef === decisionId) {
        throw commandFailure('KERNEL_LEGACY_RECORD_CORRUPT', `程序槽位 ${slotId} 的核对决定原件缺失，待核对`, 409)
      }
      throw commandFailure('KERNEL_COMPAT_GOAL_ACTION_BLOCKED',
        `程序槽位 ${slotId} 已被操作者核对，不能重复核对`, 409)
    }
    if (reservation.state === 'reserved') {
      throw commandFailure('KERNEL_COMPAT_GOAL_ACTION_BLOCKED',
        `程序槽位 ${slotId} 仍在运行（reserved），不能人工核对，等原活动结算`, 409)
    }
    if (reservation.state !== 'unknown') {
      throw commandFailure('KERNEL_COMPAT_GOAL_ACTION_BLOCKED',
        `程序槽位 ${slotId} 当前状态 ${reservation.state}，无需人工核对`, 409)
    }
    const snapshot = usageSnapshotOf(reservation)
    const { record } = await appendLegacyRecord({ stateRoot, goalId: id, ledger, record: {
      id: decisionId, kind: 'decision', decision: 'program-slot-reconcile',
      slotId, outcome: body.outcome, nodeId: slotNodeId, actor: actorValue, at, reason: reasonText,
      contractRevision, target: String(contract.target ?? ''), request, slotSnapshot: snapshot,
    } })
    const applied = reconcileProgramSlotInState(ledger, {
      id: slotId, outcome: record.outcome === 'released' ? 'released' : 'consumed', decisionRef: decisionId,
      actor: record.actor ?? actorValue, reason: record.reason ?? reasonText, at: record.at ?? at,
      expected: record.slotSnapshot ?? snapshot,
    })
    if (!applied.ok) {
      /** @type {Record<string, [number, string, string]>} */
      const errors = {
        'unknown-reservation': [404, `目标 ${id} 没有程序活动槽位 ${slotId}`, 'KERNEL_LEGACY_PROGRAM_SLOT_UNKNOWN'],
        'already-reconciled': [409, `程序槽位 ${slotId} 已被操作者核对，不能重复核对`, 'KERNEL_COMPAT_GOAL_ACTION_BLOCKED'],
        reserved: [409, `程序槽位 ${slotId} 仍在运行（reserved），不能人工核对，等原活动结算`, 'KERNEL_COMPAT_GOAL_ACTION_BLOCKED'],
        'not-unknown': [409, `程序槽位 ${slotId} 当前状态 ${reservation.state}，无需人工核对`, 'KERNEL_COMPAT_GOAL_ACTION_BLOCKED'],
        changed: [409, `程序槽位 ${slotId} 在读取后发生变化：请刷新后重新核对`, 'KERNEL_COMPAT_GOAL_ACTION_BLOCKED'],
      }
      const [status, message, code] = errors[String(applied.reason)]
        ?? [409, `程序槽位 ${slotId} 不能核对：${String(applied.reason)}`, 'KERNEL_COMPAT_GOAL_ACTION_BLOCKED']
      throw commandFailure(code, message, status)
    }
    await writeLedger()
    return { ok: true, goal, record, receipt: receiptOf(record, false), replayed: false,
      workflow: ledger, budget: ledger.budget }
  }

  if (action === 'workflow.retry') {
    requireGoalWorkflow(goal)
    const ledger = await readLedger()
    const contract = isObject(ledger.contract) ? ledger.contract : {}
    const nodeId = textOf(body.nodeId)
    const node = ledger.nodes.find(entry => String(entry?.id) === nodeId)
    if (!node) throw commandFailure('KERNEL_LEGACY_WORKFLOW_NODE_UNKNOWN', `目标 ${id} 没有节点 ${nodeId || '（空）'}`, 404)
    const requestKey = requestKeyOf(body.requestId, { required: true })
    const requestRecordId = `nodereq-${legacyHashOf(requestKey).slice(0, 32)}`
    const resultOf = record => ({ ok: true, goal, node, receipt: { id: record.id, requestId: requestKey,
      actor: record.actor, at: record.at }, replayed: false, workflow: ledger })
    const originalOf = async () => {
      const record = await readLegacyRecord({ stateRoot, goalId: id, id: requestRecordId })
      const ref = ledger.recordRefs.find(entry => entry.id === requestRecordId)
      if (ref && (!record || !legacyRecordRefMatches(ref, record))) throw roundError('workflow.retry-ledger-unavailable', '重试回执原件缺失或不符')
      return { record, ref }
    }
    return guardDecision({ stateDir: stateRoot, goalId: id, action: 'workflow.node', requestKey,
      payload: { ...body, action: 'retry' },
      snapshot: {
        contractRevision: body.expectedRevision !== undefined && body.expectedRevision !== null
          ? Number(body.expectedRevision) : Number(contract.revision ?? 0),
        target: body.expectedTarget !== undefined && body.expectedTarget !== null
          ? String(body.expectedTarget) : String(contract.target ?? ''),
        nodeId, nodeAction: 'retry',
      },
      apply: async () => {
        assertWorkflowMovable(goal)
        assertExpected(contract)
        const eligibility = retryEligibilityOf(ledger, node, await legacyRoundFacts(store, goal))
        if (!eligibility.allowed) throw Object.assign(roundError(eligibility.reasonCode, eligibility.reason, true), { i18n: eligibility.reasonI18n })
        if (body.expectedRetrySnapshot !== eligibility.snapshot) throw roundError('workflow.retry-snapshot-changed', '节点、失败、轮次或运行事实已变：请重新核对后重试', true)
        const request = { nodeId: node.id, action: 'node-retry', retrySnapshot: body.expectedRetrySnapshot,
          contractRevision: Number(contract.revision ?? 0), target: String(contract.target ?? '') }
        const original = await originalOf()
        if (original.record && canonicalJson(original.record.request) !== canonicalJson(request)) throw roundError('decision.request-conflict', '重试原件与本次请求内容不同', true)
        const record = original.record ?? { id: requestRecordId, kind: 'decision', decision: 'node-retry', requestId: requestKey,
          request, actor: compatActorOf(), contractRevision: request.contractRevision, target: request.target, at }
        await appendLegacyRecord({ stateRoot, goalId: id, ledger, record })
        if (eligibility.kind === 'rework') {
          const reason = ledger.rework?.reason ?? node.lastError?.reason ?? ''
          for (const entry of reworkPatch(ledger.nodes, node, 'code-defect', reason)) {
            const target = ledger.nodes.find(n => n.id === entry.id)
            Object.assign(target, entry.patch)
          }
          delete ledger.rework
        } else Object.assign(node, { status: 'pending', retry: false, lastError: null, updatedAt: at })
        delete node.runReconcilePending
        if (ledger.status === 'waiting') { ledger.status = 'active'; delete ledger.reason }
        ledger.updatedAt = at
        await writeLedger(ledger)
        return resultOf(record)
      },
      reconcile: async () => {
        const original = await originalOf()
        return original.record && original.ref ? { status: 'committed', result: resultOf(original.record) } : { status: 'absent' }
      },
      replayCommitted: true,
      replay: async existing => {
        const original = await originalOf()
        if (!original.record || !original.ref) throw roundError('workflow.retry-ledger-unavailable', '重试回执原件或索引缺失')
        return existing.result
      },
    })
  }

  if (action === 'workflow.resolve-finding') {
    requireGoalWorkflow(goal)
    assertWorkflowMovable(goal)
    const ledger = await readLedger()
    const contract = isObject(ledger.contract) ? ledger.contract : null
    if (!contract) throw commandFailure('KERNEL_COMPAT_GOAL_ACTION_BLOCKED', '目标还没有工作流契约', 409)
    assertExpected(contract)
    const findingId = textOf(body.findingId)
    const finding = ledger.findings.find(entry => String(entry?.id) === findingId)
    if (!finding) {
      throw commandFailure('KERNEL_LEGACY_FINDING_UNKNOWN', `目标 ${id} 没有 finding ${findingId || '（空）'}`, 404)
    }
    if (finding.category === 'code-defect') {
      throw commandFailure('KERNEL_COMPAT_GOAL_ACTION_BLOCKED', '代码缺陷必须走修复与定向复验，不能人工关闭', 409)
    }
    if (!['environment', 'business-ambiguity'].includes(finding.category)) {
      throw commandFailure('KERNEL_COMPAT_GOAL_ACTION_BLOCKED', '未知类别的发现不能人工关闭', 409)
    }
    if (!contract.confirmedAt || !textOf(contract.target)) {
      throw commandFailure('KERNEL_COMPAT_GOAL_ACTION_BLOCKED',
        '还没有确认被测版本：先确认候选版本，再处理 finding', 409)
    }
    const target = String(contract.target)
    if (body.note === undefined || typeof body.note !== 'string' || !body.note.trim()) {
      throw commandFailure('KERNEL_COMPAT_WRITE_INVALID', '处理 finding 要写明结论或依据', 400)
    }
    const note = body.note.trim().slice(0, 1000)
    const frame = textOf(body.expectedFindingDigest)
    if (!frame) {
      throw commandFailure('KERNEL_COMPAT_GOAL_ACTION_BLOCKED', '缺少发现观察快照：请刷新后重新审阅', 409)
    }
    if (frame !== findingSnapshotOf(finding, contract)) {
      throw commandFailure('KERNEL_COMPAT_GOAL_ACTION_BLOCKED', '发现观察或契约已变：请刷新后重新审阅', 409)
    }
    if (String(finding.target ?? '') !== target) {
      throw commandFailure('KERNEL_COMPAT_GOAL_ACTION_BLOCKED', '发现来自其它被测版本：先在当前候选重新观察', 409)
    }
    const requestKey = requestKeyOf(body.requestId)
    const actor = compatActorOf()
    const decisionId = requestKey ? `findingreq-${legacyHashOf(requestKey).slice(0, 32)}` : recordId('dec')
    const request = {
      findingId: finding.id, note, actor, expectedFindingDigest: frame,
      expectedTarget: target, expectedRevision: Number(contract.revision),
    }
    let record
    if (requestKey) {
      record = await readLegacyRecord({ stateRoot, goalId: id, id: decisionId })
      if (record) {
        if (canonicalJson(record.request) !== canonicalJson(request)) {
          throw commandFailure('KERNEL_COMPAT_GOAL_ACTION_BLOCKED', '请求标识已用于不同处理内容', 409)
        }
        const ref = ledger.recordRefs.find(entry => entry.id === decisionId)
        if (record.kind !== 'decision' || record.decision !== 'resolve-finding' || !ref
          || ref.digest !== recordDigest(record)) {
          throw commandFailure('KERNEL_COMPAT_GOAL_ACTION_BLOCKED', '发现处理决定原件或索引待核对', 409)
        }
      }
    }
    if (finding.state !== 'open') {
      if (record && finding.state === 'verified' && finding.resolutionDecisionRef === decisionId
        && finding.resolutionDigest === frame) {
        return { ok: true, goal, finding, replayed: true, workflow: ledger }
      }
      throw commandFailure('KERNEL_COMPAT_GOAL_ACTION_BLOCKED',
        `finding ${finding.id} 当前 ${finding.state}，不能重复处理`, 409)
    }
    if (!record) {
      const stored = await appendLegacyRecord({ stateRoot, goalId: id, ledger, record: {
        id: decisionId, kind: 'decision', decision: 'resolve-finding', findingId: finding.id,
        category: finding.category, contractRevision: Number(contract.revision ?? 1), target,
        note, actor, at, findingDigest: frame, request,
      } })
      record = stored.record
    }
    Object.assign(finding, {
      state: 'verified', verifiedTarget: target, verifiedBy: 'human',
      resolution: note, resolvedBy: actor, resolvedAt: record.at ?? at,
      resolutionRequestId: requestKey || null, resolutionDecisionRef: decisionId, resolutionDigest: frame,
    })
    const waiting = ledger.nodes.filter(node => ['waiting-human', 'waiting-external'].includes(node.status)
      && String(node.lastError?.reason ?? '').includes(finding.id))
    for (const node of waiting) Object.assign(node, { status: 'pending', retry: false, lastError: null, updatedAt: at })
    if (ledger.status === 'waiting' && waiting.length) ledger.status = 'active'
    ledger.updatedAt = at
    await writeLedger(ledger)
    return { ok: true, goal, finding, replayed: false, workflow: ledger }
  }

  // ac.confirm — non-workflow goals write acResults; workflow goals append a human verification record.
  if (isObject(goal.workflowRef)) {
    const ledger = await readLedger()
    const contract = isObject(ledger.contract) ? ledger.contract : null
    if (!contract) throw commandFailure('KERNEL_COMPAT_GOAL_ACTION_BLOCKED', '目标还没有工作流契约', 409)
    const acId = textOf(body.acId)
    if (!acId) throw commandFailure('KERNEL_COMPAT_WRITE_INVALID', 'acId 不能为空', 400)
    if (!['passed', 'failed', 'pending'].includes(body.result)) {
      throw commandFailure('KERNEL_COMPAT_WRITE_INVALID', 'result 只能是 passed / failed / pending', 400)
    }
    if (body.evidence !== undefined && typeof body.evidence !== 'string') {
      throw commandFailure('KERNEL_COMPAT_WRITE_INVALID', 'evidence 必须是字符串', 400)
    }
    if (body.evidenceRefs !== undefined && (!Array.isArray(body.evidenceRefs)
      || body.evidenceRefs.some(ref => typeof ref !== 'string'))) {
      throw commandFailure('KERNEL_COMPAT_WRITE_INVALID', 'evidenceRefs 必须是字符串数组', 400)
    }
    const requestKey = requestKeyOf(body.requestId)
    assertExpected(contract)
    if (String(goal.state ?? '') === 'done') {
      throw commandFailure('KERNEL_COMPAT_GOAL_ACTION_BLOCKED', '目标已收口：判定已随记录签字，要改判定请开新目标。', 409)
    }
    const entry = (Array.isArray(contract.acs) ? contract.acs : [])
      .find(ac => String(ac.id).toUpperCase() === acId.toUpperCase())
    if (!entry) {
      throw commandFailure('KERNEL_LEGACY_GOAL_AC_UNKNOWN', `未知 AC：${acId}（不在这个目标的契约范围内）`, 404)
    }
    if (!textOf(contract.target) || !contract.confirmedAt) {
      throw commandFailure('KERNEL_COMPAT_GOAL_ACTION_BLOCKED',
        '还没有确认被测版本：先「确认候选版本」，再记录人工结论', 409)
    }
    const note = typeof body.evidence === 'string' ? body.evidence.trim().slice(0, 1000) : ''
    const refs = (Array.isArray(body.evidenceRefs) ? body.evidenceRefs : [])
      .map(ref => String(ref ?? '').trim()).filter(Boolean).slice(0, 8)
    if (body.result === 'passed' && !refs.length && note) refs.push(`manual:${note.slice(0, 200)}`)
    const verdict = body.result === 'pending' ? 'not-run' : body.result
    const observed = note || (verdict === 'passed' ? '人工确认通过'
      : verdict === 'failed' ? '人工确认不通过' : '人工撤回判定')
    const actor = compatActorOf()
    const attempt = requestKey ? `req-${requestKey.slice(0, 48)}` : recordId('try')
    const record = {
      acId: entry.id, acDigest: entry.digest, contractRevision: Number(contract.revision),
      specDigest: String(contract.specDigest ?? ''), target: String(contract.target ?? ''),
      environment: String(contract.environment ?? goal.env ?? ''),
      verifier: { kind: 'human', id: actor.id },
      method: '面板人工确认', observed, result: verdict,
      evidenceRefs: refs, at, attempt, by: actor,
    }
    const recordIdFor = requestKey ? `acreq-${legacyHashOf(requestKey).slice(0, 32)}` : recordId('ver')
    if (requestKey) {
      const existing = await readLegacyRecord({ stateRoot, goalId: id, id: recordIdFor })
      if (existing) {
        if (comparableRecord(existing) !== comparableRecord(record)) {
          throw commandFailure('KERNEL_LEGACY_RECORD_CONFLICT', `requestId ${requestKey} 已经用在不同的验证内容上`, 409)
        }
        return { ok: true, goal, workflow: ledger, receipt: { ...existing, goalId: id }, replayed: true }
      }
    }
    const { record: stored } = await appendLegacyRecord({ stateRoot, goalId: id, ledger,
      record: { id: recordIdFor, kind: 'verification', ...record } })
    ledger.updatedAt = at
    await writeLedger(ledger)
    return { ok: true, goal, workflow: ledger, receipt: { ...stored, goalId: id }, replayed: false }
  }
  const acId = textOf(body.acId)
  if (!acId) throw commandFailure('KERNEL_COMPAT_WRITE_INVALID', 'acId 不能为空', 400)
  if (!['passed', 'failed', 'pending'].includes(body.result)) {
    throw commandFailure('KERNEL_COMPAT_WRITE_INVALID', 'result 只能是 passed / failed / pending', 400)
  }
  if (body.evidence !== undefined && typeof body.evidence !== 'string') {
    throw commandFailure('KERNEL_COMPAT_WRITE_INVALID', 'evidence 必须是字符串', 400)
  }
  const note = typeof body.evidence === 'string' ? body.evidence.trim().slice(0, 1000) : ''
  if (String(goal.state ?? '') === 'done') {
    throw commandFailure('KERNEL_COMPAT_GOAL_ACTION_BLOCKED', '目标已收口：判定已随记录签字，要改判定请开新目标。', 409)
  }
  const known = Array.isArray(goal.specs?.acIds) ? goal.specs.acIds.filter(value => typeof value === 'string') : []
  if (!known.includes(acId)) {
    throw commandFailure('KERNEL_LEGACY_GOAL_AC_UNKNOWN', `未知 AC：${acId}（不在这个目标的规格范围内）`, 404)
  }
  goal.acResults = { ...(isObject(goal.acResults) ? goal.acResults : {}), [acId]: body.result }
  const sources = { ...(isObject(goal.acSources) ? goal.acSources : {}) }
  if (body.result === 'pending') delete sources[acId]
  else sources[acId] = { kind: 'manual', at }
  goal.acSources = sources
  if (body.result === 'pending') {
    if (isObject(goal.acEvidence) && Object.hasOwn(goal.acEvidence, acId)) {
      const rest = { ...goal.acEvidence }
      delete rest[acId]
      goal.acEvidence = rest
    }
  } else if (note) {
    goal.acEvidence = { ...(isObject(goal.acEvidence) ? goal.acEvidence : {}), [acId]: { text: note, at } }
  }
  goal.updatedAt = at
  const verdict = body.result === 'passed' ? '通过' : body.result === 'failed' ? '不通过' : '待确认'
  pushGoalActivity(goal, { at, kind: 'ac-confirm',
    text: `${acId} 人工确认：${verdict}${note ? ` · ${note.slice(0, 120)}` : ''}`, ref: acId })
  recomputeLegacyGoalConditions(goal)
  await writeRuntimeJson(store, 'goals.json', goalsDoc)
  return { ok: true, goal, receipt: null }
}

/** Deterministic outcome mapping for one workflow node from its ticket in the working copy. */
export function legacyNodeOutcome(node, ticket, run = undefined) {
  const status = String(ticket?.status ?? '')
  if (runExitUnconfirmed(run)) {
    const runId = String(run?.id ?? ticket?.runId ?? '')
    const statusLabel = run?.exitConfirmed === false || run?.worker?.exitConfirmed === false
      ? 'interrupted' : String(run?.status ?? '') || 'interrupted'
    return { state: 'wait', recoverable: true, exitUnconfirmed: true, runId,
      reason: `工单 ${ticket?.id ?? '—'} 的运行 ${runId || '—'} 退出未确认：保留预算占用，等待核对后再推进`,
      reasonI18n: { code: 'workflow.ticket-run-interrupted-waiting',
        values: { ticket: String(ticket?.id ?? '—'), runId: runId || '—', status: statusLabel } } }
  }
  const quota = quotaOutcome(ticket, run)
  if (quota) return quota
  const deliverable = node?.deliverable === 'change' ? 'change' : 'report'
  if (SUCCESS_TICKET_STATUSES.has(status) || status === 'workflow-held') {
    if (deliverable === 'change') {
      const candidate = ticket?.workflowHold?.candidate ?? ticket?.candidate
      if (!isObject(candidate) || typeof candidate.commit !== 'string' || !candidate.commit.trim()) {
        return { state: 'failed', failureClass: 'code-defect', reason: '变更工单没有冻结候选，不能作为通过证据' }
      }
      const label = String(candidate.id ?? candidate.commit)
      return {
        state: 'succeeded', outputDigest: String(candidate.digest ?? candidate.commit),
        outputs: { candidate }, summary: `候选 ${label}`,
      }
    }
    const report = String(ticket?.links?.report?.text ?? '')
    if (!report.trim()) {
      return { state: 'failed', failureClass: 'code-defect', reason: '工单没有留下结论正文' }
    }
    return {
      state: 'succeeded', outputDigest: `sha256:${sha256(report)}`,
      outputs: { report: report.slice(0, 4000),
        ...(node?.taskRole === 're-verify' && ticket?.workflow?.deploymentKey
          ? { deploymentKey: String(ticket.workflow.deploymentKey) } : {}) },
      summary: report.replace(/\s+/g, ' ').trim().slice(0, 200),
    }
  }
  if (FAILURE_TICKET_STATUSES.has(status)) {
    return { state: 'failed', failureClass: 'code-defect', reason: String(ticket?.error ?? `工单结束于 ${status}`) }
  }
  return { state: 'wait', reason: `工单 ${ticket?.id ?? '—'} 当前 ${status || '未知'}`, status }
}

/** Resolve the Run for one workflow Ticket and verify it belongs to this goal/ticket/node. */
function legacyRunResolution({ liveDoc, goal, node, ticket }) {
  const baseProblem = runOwnershipProblem({ goalId: goal?.id, nodeId: node?.id, ticketId: ticket?.id, ticket })
  if (baseProblem) return { run: undefined, runId: '', problem: baseProblem }
  const runs = Array.isArray(liveDoc?.runs) ? liveDoc.runs : []
  const ticketRunId = textOf(ticket?.runId) || textOf(ticket?.workflowHold?.runId)
  let run
  if (ticketRunId) {
    run = runs.find(entry => isObject(entry) && entry.id === ticketRunId)
    if (!run) {
      return { run: undefined, runId: ticketRunId,
        problem: { field: 'run', reason: `引用的运行 ${ticketRunId} 不存在` } }
    }
  } else {
    run = [...runs].reverse().find(entry => isObject(entry) && entry.ticketId === ticket?.id)
  }
  if (run) {
    const runProblem = runOwnershipProblem({ goalId: goal?.id, nodeId: node?.id, ticketId: ticket?.id, ticket, run })
    if (runProblem) return { run, runId: String(run.id ?? ''), problem: runProblem }
  }
  return { run, runId: run?.id ? String(run.id) : '' }
}

function inputDigestsFor(nodes, contract, revision) {
  const byId = new Map(nodes.map(node => [String(node?.id ?? ''), node]))
  const digests = {}
  for (const node of nodes) {
    const upstream = (Array.isArray(node?.dependsOn) ? node.dependsOn : [])
      .map(id => byId.get(String(id))).filter(Boolean)
      .map(entry => ({ id: entry.id, digest: entry.outputDigest ?? '' }))
    digests[node.id] = nodeInputDigestOf({
      contractRevision: Number(contract?.contractRevision ?? revision ?? 0),
      specDigest: contract?.specDigest, methodDigest: contract?.methodDigest, risk: contract?.risk,
      target: node?.bindsTarget ? contract?.target : '', node, upstream,
    })
  }
  return digests
}

function legacyEndpointOf(nodes, implementTicket) {
  const list = Array.isArray(nodes) ? nodes : []
  const prReady = list.find(node => node?.taskRole === 'pr-ready' && node?.status === 'succeeded')
  const deliver = list.find(node => node?.taskRole === 'deliver' && node?.status === 'succeeded')
  const reported = String(prReady?.outputs?.endpoint ?? deliver?.outputs?.delivery ?? '')
  const status = String(implementTicket?.status ?? '')
  if (reported) return reported
  if (status === 'merged' || status === 'deployed') return status
  return prReady ? 'pr-ready' : 'completed'
}

async function markGoalDone(goalsDoc, goal, endpoint, at) {
  Object.assign(goal, { state: 'done', phase: 'verdict', endpoint, updatedAt: at })
  goal.activity = [...(Array.isArray(goal.activity) ? goal.activity : []),
    { at, kind: 'verdict', text: `目标完成：工作流终点 ${endpoint}` }]
  return goalsDoc
}

async function advanceGoal({ store, config, goal, goalsDoc, liveDoc, ledger, execute, programDeps, paused, maxPasses }) {
  const report = {
    goalId: goal.id, status: String(ledger.status ?? ''), dispatched: [], completedNodes: [], failedNodes: [],
    waiting: null, waitingNodeId: null, completed: false, endpoint: null, paused: false, passes: 0,
  }
  let goalChanged = false
  const ledgerRel = `workflow/${goal.id}/state.json`
  const journalStore = { goalId: goal.id, dir: join(runtimeStateDir(store), 'workflow', goal.id) }
  if (await readRoundJournal(journalStore) || ledger.budget.roundAdjustmentPending) {
    ledger.roundRecoveryPending = true
    report.waiting = '轮次调额尚未一致提交：重放原请求或恢复原件后继续'
    return { report, goalChanged }
  }
  const authorizationId = ledger.budget.roundAuthorization?.recordId
  if (authorizationId) {
    const original = await readLegacyRecord({ stateRoot: runtimeStateDir(store), goalId: goal.id, id: authorizationId })
    if (!original || !ledger.recordRefs.some(ref => ref.id === authorizationId && legacyRecordRefMatches(ref, original))) {
      report.waiting = '轮次授权原件缺失或不符：先恢复原件'
      return { report, goalChanged }
    }
  }
  const effectiveRounds = roundLimitsOf({ goal, state: ledger,
    workflow: configRepos(config).find(repo => repo.id === (goal.repo ?? goal.repoId))?.workflow }).effective
  if (ledger.budget.limits.iterations === undefined || effectiveRounds < ledger.budget.limits.iterations) {
    ledger.budget.limits.iterations = effectiveRounds
    await writeRuntimeJson(store, ledgerRel, ledger)
  }
  const coordination = new CoordinationStore({ stateDir: runtimeStateDir(store) })
  await coordination.load()
  const handoffStateRoot = runtimeStateDir(store)
  coordination.evaluateEvidence = async input => {
    const base = {
      goalId: String(input?.goalId ?? goal.id), planId: String(input?.planId ?? ''),
      planRevision: Number(input?.planRevision ?? 0),
    }
    const current = await readRuntimeJson(store, ledgerRel).catch(() => null)
    if (!isObject(current)) return { ...base, outcome: 'unreadable', acs: [] }
    const verified = await evaluateLegacyVerification({ stateRoot: handoffStateRoot, goalId: goal.id, ledger: current })
    if (verified.problem) return { ...base, outcome: 'unreadable', acs: [] }
    const contract = isObject(current.contract) ? current.contract : {}
    const target = String(contract.target ?? '').trim()
    const acs = (verified.evaluation?.results ?? []).map(ac => ({
      acId: String(ac.acId ?? ''), state: String(ac.state ?? 'unverified'),
      validity: String(ac.validity ?? 'unbound'), reason: String(ac.reason ?? ''),
      evidenceRefs: Array.isArray(ac.evidenceRefs) ? ac.evidenceRefs : [],
    }))
    const requestedTarget = typeof input?.target === 'string' ? input.target.trim() : ''
    const confirmed = Boolean(contract.confirmedAt) && Boolean(target)
    const outcome = !confirmed || (requestedTarget && requestedTarget !== target)
      ? 'incomplete' : String(verified.evaluation?.outcome ?? 'unverified')
    return { ...base, outcome, acs, target }
  }
  const handoffEngine = { stateDir: handoffStateRoot, coordination }
  const outcomeWithHandoff = async (node, ticket, base = legacyNodeOutcome(node, ticket)) => {
    if (base.state !== 'succeeded') return base
    const handoff = await collaborationHandoffForNode({ engine: handoffEngine, goalId: goal.id, node, baseOutcome: base })
    if (!handoff) return base
    if (!handoff.ready) {
      return { state: 'wait', handoffPending: true, reason: handoff.wait.reason, reasonI18n: handoff.wait.reasonI18n }
    }
    return handoff.outcome
  }
  const settleTerminalAttempt = ({ node, ticket, run, runId, settlement, at }) => {
    const intention = (Array.isArray(ledger.intentions) ? ledger.intentions : [])
      .find(entry => entry?.ticketId === ticket.id)
    if (!intention) return { ok: true, skipped: 'no-intention' }
    const tokens = run ? runUsageTokensOf(run) : undefined
    const settled = settleAttemptInState(ledger, {
      id: intention.key, outcome: settlement.outcome,
      tokens: settlement.outcome === 'released' ? undefined : tokens,
      goalId: goal.id, nodeId: node.id, ticketId: ticket.id,
      ...(runId ? { runId } : {}),
      now: at,
    })
    if (settled.ok) {
      intention.status = settlement.outcome === 'released' ? 'released'
        : settlement.outcome === 'unknown' ? 'failed' : 'finished'
      intention.updatedAt = at
    }
    return settled
  }
  const settleMismatchProblem = result => result?.ok === false
    && ['owner-mismatch', 'duplicate-run'].includes(result.reason)
  const failSettlement = async ({ node, reason, at }) => {
    const label = `预算结算归属核对失败：${reason}`
    Object.assign(node, { status: 'waiting-external', retry: false, updatedAt: at,
      lastError: { class: 'environment', code: 'run-owner-mismatch', reason: label } })
    ledger.status = 'waiting'
    ledger.reason = label
    delete ledger.reasonI18n
    ledger.updatedAt = at
    report.status = 'waiting'
    report.waiting = label
    report.waitingNodeId = node.id
    await writeRuntimeJson(store, ledgerRel, ledger)
    return { report, goalChanged }
  }
  for (let pass = 0; pass < maxPasses; pass += 1) {
    report.passes = pass + 1
    const at = new Date().toISOString()
    const nodes = Array.isArray(ledger.nodes) ? ledger.nodes : (ledger.nodes = [])
    const revision = Number(goal.workflowRef?.contractRevision ?? ledger.revision ?? 0)
    const contract = { ...(isObject(ledger.contract) ? ledger.contract : {}), contractRevision: revision }
    let reconciled = false
    let ledgerChanged = false
    let liveChanged = false
    // 0. A program slot persisted as reserved was interrupted mid-action (advance is serialized, so only a previous
    // process could leave it): keep the slot occupied as unknown and park the node instead of replaying.
    let recoveredProgram = false
    const reservedProgramSlots = (Array.isArray(ledger.budget?.reservations) ? ledger.budget.reservations : [])
      .filter(entry => isObject(entry) && entry.kind === 'program' && entry.state === 'reserved')
    for (const slot of reservedProgramSlots) {
      const node = nodes.find(entry => isObject(entry) && String(entry.id) === String(slot.nodeId))
      if (!node || node.status === 'succeeded') continue
      settleProgramSlotInState(ledger, { id: slot.id, outcome: 'unknown', now: at })
      const reason = '上一轮程序活动结果未知：保留占用，先核对原执行，不能自动重放'
      Object.assign(node, { status: 'waiting-external', retry: false, updatedAt: at,
        lastError: { class: 'environment', reason, reasonI18n: { code: 'workflow.program-reconcile' } } })
      const key = String(slot.id).startsWith('program:') ? String(slot.id).slice('program:'.length) : ''
      const intention = (Array.isArray(ledger.intentions) ? ledger.intentions : [])
        .find(entry => entry?.key === key)
      if (intention) { intention.status = 'failed'; intention.updatedAt = at }
      report.status = 'waiting'
      report.waiting = reason
      report.waitingNodeId = node.id
      ledgerChanged = true
      ledger.updatedAt = at
      recoveredProgram = true
    }
    for (const node of nodes) {
      if (!isObject(node)) continue
      const nodeKind = node.kind ?? node.executorType
      if (nodeKind !== 'program') continue
      if (!['running', 'dispatching'].includes(String(node.status ?? ''))) continue
      Object.assign(node, { status: 'pending', retry: false, lastError: null, updatedAt: at })
      ledgerChanged = true
      ledger.updatedAt = at
      recoveredProgram = true
    }
    if (recoveredProgram) {
      await writeRuntimeJson(store, ledgerRel, ledger)
      continue
    }
    // 1. Reconcile nodes whose ticket already left the in-flight state (including handoff-parked parent nodes).
    for (const node of nodes) {
      if (!isObject(node)) continue
      const nodeKind = node.kind ?? node.executorType
      if (nodeKind === 'program') continue
      const handoffParked = node.status === 'waiting-external' && node.ticketId
        && String(node.lastError?.reasonI18n?.code ?? '').startsWith('workflow.collab-handoff-')
      const runInterruptedParked = node.status === 'waiting-external' && node.ticketId
        && (node.lastError?.code === 'run-interrupted'
          || node.lastError?.reasonI18n?.code === 'workflow.ticket-run-interrupted-waiting')
      const consumedReconciledPending = Boolean(node.ticketId && runReconcilePendingOf(ledger, node))
      const handoffFrozen = node.status === 'waiting-external' && Boolean(node.ticketId)
        && (node.handoffUnknown === true || node.lastError?.reasonI18n?.code === 'workflow.handoff-unknown')
      if (!['dispatching', 'running'].includes(node.status) && !handoffParked && !runInterruptedParked
        && !consumedReconciledPending && !handoffFrozen) continue
      const ticket = node.ticketId ? liveDoc.tickets?.[node.ticketId] : undefined
      if (handoffFrozen && isObject(ticket) && ticket.status === 'unknown' && ticket.handoff?.type === 'ticket') {
        report.waiting = '旧控制者在飞接管：状态未知，需人工核对或迟到确认'
        report.waitingNodeId = node.id
        continue
      }
      if (!ticket) {
        if (consumedReconciledPending) {
          Object.assign(node, { status: 'waiting-external', retry: false, updatedAt: at,
            lastError: { class: 'environment', code: 'run-interrupted',
              reason: `已核对运行已发生，但原工单 ${node.ticketId} 不存在：请显式重试` } })
          delete node.runReconcilePending
          ledgerChanged = true
          reconciled = true
          continue
        }
        const intention = (Array.isArray(ledger.intentions) ? ledger.intentions : [])
          .find(entry => entry?.ticketId === node.ticketId)
        if (intention) {
          const settled = settleAttemptInState(ledger, { id: intention.key, outcome: 'unknown',
            goalId: goal.id, nodeId: node.id, now: at })
          if (settled.ok) { intention.status = 'failed'; intention.updatedAt = at }
        }
        node.status = 'pending'
        node.lastError = { class: 'environment', reason: '节点工单丢失' }
        node.updatedAt = at
        ledgerChanged = true
        reconciled = true
        continue
      }
      const resolvedRun = legacyRunResolution({ liveDoc, goal, node, ticket })
      if (resolvedRun.problem) {
        settleTerminalAttempt({ node, ticket, run: undefined, runId: '',
          settlement: { outcome: 'unknown' }, at })
        const label = `运行归属核对失败：${resolvedRun.problem.reason}`
        if (consumedReconciledPending) delete node.runReconcilePending
        Object.assign(node, { status: 'waiting-external', retry: false, updatedAt: at,
          lastError: { class: 'environment', code: 'run-owner-mismatch', reason: label } })
        ledger.status = 'waiting'
        ledger.reason = label
        delete ledger.reasonI18n
        ledger.updatedAt = at
        report.status = 'waiting'
        report.waiting = label
        report.waitingNodeId = node.id
        await writeRuntimeJson(store, ledgerRel, ledger)
        return { report, goalChanged }
      }
      const run = awaitingExit(ledger, ticket, resolvedRun.run)
        ? { ...resolvedRun.run, exitConfirmed: false } : resolvedRun.run
      const runId = resolvedRun.runId
      const baseOutcome = legacyNodeOutcome(node, ticket, run)
      const settlement = settlementOutcomeOfTicket({ status: ticket.status, run,
        notStarted: ticketConfirmedNotStarted({ ticket, run }) })
      const outcome = await outcomeWithHandoff(node, ticket, baseOutcome)
      const terminal = baseOutcome.state === 'succeeded' || baseOutcome.state === 'failed'
      const ticketBusy = BUSY_LEGACY_TICKET_STATUSES.has(String(ticket.status ?? ''))
      const shouldSettleWait = !terminal && !ticketBusy && settlement.reason !== 'start-unknown'
      if (terminal || shouldSettleWait) {
        const settled = settleTerminalAttempt({ node, ticket, run, runId, settlement, at })
        if (settleMismatchProblem(settled)) {
          return failSettlement({ node, reason: String(settled.detail ?? settled.reason ?? '身份冲突'), at })
        }
        if (shouldSettleWait) {
          if (settled?.unchanged !== true) ledgerChanged = true
          if (settlement.outcome === 'unknown') {
            const reason = String(baseOutcome.reason ?? '运行退出结果未知：保留预算占用，等待核对后再推进')
            const lastError = { class: 'environment', code: 'run-interrupted', reason,
              ...(baseOutcome.reasonI18n ? { reasonI18n: baseOutcome.reasonI18n } : {}) }
            if (node.status !== 'waiting-external' || node.lastError?.code !== 'run-interrupted'
              || node.lastError?.reason !== reason) {
              if (consumedReconciledPending) delete node.runReconcilePending
              Object.assign(node, { status: 'waiting-external', retry: false, updatedAt: at, lastError })
              ledgerChanged = true
            }
            report.waiting = reason
            report.waitingNodeId = node.id
          }
        }
      }
      if (outcome.state === 'wait') {
        if (outcome.handoffPending) {
          if (consumedReconciledPending) delete node.runReconcilePending
          Object.assign(node, {
            status: 'waiting-external', retry: false, updatedAt: at,
            lastError: { class: 'environment', reason: outcome.reason,
              ...(outcome.reasonI18n ? { reasonI18n: outcome.reasonI18n } : {}) },
          })
          ledgerChanged = true
          reconciled = true
        }
        report.waiting = outcome.reason
        report.waitingNodeId = node.id
        continue
      }
      if (outcome.state === 'succeeded') {
        if (consumedReconciledPending) delete node.runReconcilePending
        delete node.handoffUnknown
        Object.assign(node, {
          status: 'succeeded', outputDigest: outcome.outputDigest, outputs: outcome.outputs ?? {},
          summary: outcome.summary, retry: false, lastError: null,
          inputDigest: String(ticket.workflow?.inputDigest ?? node.inputDigest ?? ''),
          outputRefs: [...new Set([...(Array.isArray(node.outputRefs) ? node.outputRefs : []), `ticket:${ticket.id}`])],
          updatedAt: at,
        })
        report.completedNodes.push(node.id)
        ledgerChanged = true
        reconciled = true
        continue
      }
      if (consumedReconciledPending) delete node.runReconcilePending
      Object.assign(node, {
        status: 'failed', retry: false, updatedAt: at,
        lastError: { class: outcome.failureClass ?? 'code-defect', reason: outcome.reason },
      })
      ledger.status = 'waiting'
      ledger.reason = outcome.reason
      ledger.updatedAt = at
      report.failedNodes.push({ nodeId: node.id, reason: outcome.reason })
      report.status = 'waiting'
      report.waiting = outcome.reason
      report.waitingNodeId = node.id
      await writeRuntimeJson(store, ledgerRel, ledger)
      return { report, goalChanged }
    }
    if (reconciled) {
      if (ledgerChanged) await writeRuntimeJson(store, ledgerRel, ledger)
      continue
    }
    // 2. Pure planner decides the next action.
    const digests = inputDigestsFor(nodes, contract, revision)
    const action = nextActionOf({ goalId: goal.id, contractRevision: revision, nodes, inputDigests: digests })
    if (action.action === 'stop') {
      const allDone = nodes.length > 0 && nodes.every(node => node.status === 'succeeded')
      if (allDone) {
        const implementNode = nodes.find(node => node.taskRole === 'implement')
        const implementTicket = implementNode?.ticketId ? liveDoc.tickets?.[implementNode.ticketId] : undefined
        const endpoint = legacyEndpointOf(nodes, implementTicket)
        ledger.status = 'completed'
        ledger.endpoint = endpoint
        ledger.updatedAt = at
        await writeRuntimeJson(store, ledgerRel, ledger)
        await markGoalDone(goalsDoc, goal, endpoint, at)
        goalChanged = true
        report.status = 'completed'
        report.completed = true
        report.endpoint = endpoint
        report.waiting = null
        report.waitingNodeId = null
        return { report, goalChanged }
      }
      ledger.status = 'waiting'
      ledger.reason = action.reason
      ledger.updatedAt = at
      await writeRuntimeJson(store, ledgerRel, ledger)
      report.status = 'waiting'
      report.waiting = action.reason
      report.waitingNodeId = action.nodeId ?? null
      return { report, goalChanged }
    }
    if (action.action === 'wait') {
      if (action.status === 'waiting-human' && action.nodeId) {
        const node = nodes.find(entry => String(entry.id) === String(action.nodeId))
        if (node && node.status !== 'waiting-human') {
          node.status = 'waiting-human'
          node.lastError = null
          node.updatedAt = at
          ledgerChanged = true
        }
      }
      if (ledgerChanged) await writeRuntimeJson(store, ledgerRel, ledger)
      report.status = String(ledger.status ?? '')
      report.waiting = action.reason
      report.waitingNodeId = action.nodeId ?? null
      return { report, goalChanged }
    }
    // 3. Dispatch a ready node.
    const node = nodes.find(entry => String(entry.id) === String(action.nodeId))
    if (!node) {
      report.waiting = `节点 ${action.nodeId} 不在台账里`
      report.waitingNodeId = action.nodeId ?? null
      return { report, goalChanged }
    }
    const kind = node.kind ?? node.executorType
    if (paused) {
      report.paused = true
      report.status = String(ledger.status ?? '')
      report.waiting = '旧配置暂停派发（live.json paused/pausedDispatch）'
      report.waitingNodeId = node.id
      return { report, goalChanged }
    }
    if (kind === 'program' || action.actionKind === 'run-program-node') {
      const attemptDigest = String(digests[node.id] ?? node.inputDigest ?? '')
      const plan = planIntentionInState(ledger, {
        key: action.key, nodeId: node.id, actionKind: action.actionKind, inputDigest: attemptDigest,
        params: { attempt: action.attempt, taskRole: node.taskRole ?? node.id }, now: at,
      })
      if (!plan.ok) {
        const reason = `预算用尽：${plan.limit} 已达到 ${plan.allowed}`
        ledger.status = 'waiting'
        ledger.reason = reason
        ledger.reasonI18n = { code: 'workflow.budget-exhausted', values: { limit: String(plan.limit), allowed: String(plan.allowed) } }
        ledger.updatedAt = at
        await writeRuntimeJson(store, ledgerRel, ledger)
        report.status = 'waiting'
        report.waiting = reason
        report.waitingNodeId = node.id
        return { report, goalChanged }
      }
      const intention = plan.intention ?? (Array.isArray(ledger.intentions) ? ledger.intentions : [])
        .find(entry => entry?.key === action.key)
      intention.status = 'planned'
      intention.updatedAt = at
      const needsSlot = PROGRAM_POOL_ROLES.has(String(node.taskRole ?? ''))
      const slotId = `program:${action.key}`
      if (needsSlot) {
        const slot = reserveProgramSlotInState(ledger, { id: slotId, nodeId: node.id, now: at })
        if (!slot.ok) {
          const consumed = slot.reason === 'consumed'
          const unknown = slot.reason === 'unknown'
          const reason = consumed
            ? String(slot.detail ?? '该程序槽位已由人工核对确认外部动作已发生：同一动作键不能重新预留，避免重复执行')
            : unknown
              ? '上一轮程序活动结果未知：保留占用，先核对原执行，不能自动重放'
              : String(slot.detail ?? '程序活动无法取得并发槽位')
          node.status = consumed ? 'waiting-human' : unknown ? 'waiting-external' : 'pending'
          node.lastError = { class: 'environment', reason,
            reasonI18n: consumed
              ? { code: 'workflow.program-consumed' }
              : unknown
                ? { code: 'workflow.program-reconcile' }
                : { code: 'workflow.pool-full', values: { limit: '—', active: '—' } } }
          node.updatedAt = at
          ledger.updatedAt = at
          await writeRuntimeJson(store, ledgerRel, ledger)
          report.status = String(ledger.status ?? '')
          report.waiting = reason
          report.waitingNodeId = node.id
          return { report, goalChanged }
        }
      }
      Object.assign(node, { status: 'running', attempt: action.attempt, inputDigest: attemptDigest,
        retry: false, updatedAt: at })
      intention.status = 'running'
      intention.updatedAt = at
      ledger.updatedAt = at
      if (liveChanged) await writeRuntimeJson(store, 'live-state.json', liveDoc)
      await writeRuntimeJson(store, ledgerRel, ledger)
      let outcome
      /** @type {'consumed'|'unknown'} */
      let slotOutcome = 'unknown'
      try {
        outcome = await runLegacyProgramNode({
          goal, node, nodes, ledger, liveDoc, config, deps: programDeps ?? {}, stateRoot: runtimeStateDir(store), at,
        })
        slotOutcome = 'consumed'
      } catch (error) {
        outcome = { state: 'failed', failureClass: 'environment',
          reason: `程序节点执行异常：${error instanceof Error ? error.message : String(error)}` }
      } finally {
        if (needsSlot) settleProgramSlotInState(ledger, { id: slotId, outcome: slotOutcome, now: at })
      }
      const applyNodePatches = () => {
        if (!Array.isArray(outcome?.nodePatches)) return
        for (const item of outcome.nodePatches) {
          if (!isObject(item) || typeof item.id !== 'string' || !isObject(item.patch)) continue
          const target = nodes.find(entry => String(entry?.id) === item.id)
          if (target) Object.assign(target, item.patch, { updatedAt: at })
        }
      }
      if (outcome?.ticketChanged) liveChanged = true
      if (outcome?.state === 'succeeded') {
        Object.assign(node, {
          status: 'succeeded', outputDigest: outcome.outputDigest ?? '', outputs: outcome.outputs ?? {},
          summary: outcome.summary ?? '', retry: false, lastError: null, inputDigest: attemptDigest,
          outputRefs: [...new Set([...(Array.isArray(node.outputRefs) ? node.outputRefs : []), `program:${node.id}`])],
          updatedAt: at,
        })
        applyNodePatches()
        intention.status = 'finished'
        intention.outputRefs = [`program:${node.id}`]
        intention.updatedAt = at
        ledger.updatedAt = at
        report.completedNodes.push(node.id)
        if (liveChanged) await writeRuntimeJson(store, 'live-state.json', liveDoc)
        await writeRuntimeJson(store, ledgerRel, ledger)
        report.waiting = null
        report.waitingNodeId = null
        continue
      }
      if (outcome?.state === 'wait') {
        const reason = String(outcome.reason ?? '程序节点等待外部结果')
        const lastError = { class: outcome.failureClass ?? 'environment', ...(outcome.code ? { code: outcome.code } : {}), reason }
        if (outcome.waitingHuman) node.status = 'waiting-human'
        else if (outcome.external) node.status = 'waiting-external'
        else node.status = 'pending'
        node.lastError = lastError
        node.updatedAt = at
        if (outcome.retestNodeId) {
          const retest = nodes.find(entry => String(entry.id) === String(outcome.retestNodeId))
          if (retest) {
            Object.assign(retest, {
              status: 'pending', ticketId: null, outputDigest: '', retry: false,
              lastError: { class: 'environment', code: 'report-invalid', reason: outcome.retestReason ?? reason }, updatedAt: at,
            })
          }
        }
        applyNodePatches()
        intention.status = 'planned'
        intention.updatedAt = at
        ledger.updatedAt = at
        if (liveChanged) await writeRuntimeJson(store, 'live-state.json', liveDoc)
        await writeRuntimeJson(store, ledgerRel, ledger)
        report.status = String(ledger.status ?? '')
        report.waiting = reason
        report.waitingNodeId = outcome.retestNodeId ?? node.id
        return { report, goalChanged }
      }
      if (outcome?.failureClass === 'environment') {
        const reason = String(outcome.reason ?? '程序节点外部失败')
        node.status = 'waiting-external'
        node.lastError = { class: 'environment', ...(outcome.code ? { code: outcome.code } : {}), reason }
        node.updatedAt = at
        applyNodePatches()
        intention.status = 'planned'
        intention.updatedAt = at
        ledger.updatedAt = at
        if (liveChanged) await writeRuntimeJson(store, 'live-state.json', liveDoc)
        await writeRuntimeJson(store, ledgerRel, ledger)
        report.status = String(ledger.status ?? '')
        report.waiting = reason
        report.waitingNodeId = node.id
        return { report, goalChanged }
      }
      const reason = String(outcome?.reason ?? '程序节点失败')
      Object.assign(node, {
        status: 'failed', retry: false, outputDigest: '', updatedAt: at,
        lastError: { class: outcome?.failureClass ?? 'code-defect', ...(outcome?.code ? { code: outcome.code } : {}), reason },
      })
      applyNodePatches()
      ledger.status = 'waiting'
      ledger.reason = reason
      ledger.updatedAt = at
      intention.status = 'failed'
      intention.updatedAt = at
      report.failedNodes.push({ nodeId: node.id, reason })
      report.status = 'waiting'
      report.waiting = reason
      report.waitingNodeId = node.id
      if (liveChanged) await writeRuntimeJson(store, 'live-state.json', liveDoc)
      await writeRuntimeJson(store, ledgerRel, ledger)
      return { report, goalChanged }
    }
    if (kind !== 'bot' || action.actionKind !== 'dispatch-node') {
      report.waiting = action.reason ?? `节点 ${node.id} 的执行者未知`
      report.waitingNodeId = node.id
      return { report, goalChanged }
    }
    const attemptDigest = String(digests[node.id] ?? node.inputDigest ?? '')
    const plan = planIntentionInState(ledger, {
      key: action.key, nodeId: node.id, actionKind: action.actionKind, inputDigest: attemptDigest,
      params: { attempt: action.attempt, taskRole: node.taskRole ?? node.id }, now: at,
    })
    if (!plan.ok) {
      const reason = `预算用尽：${plan.limit} 已达到 ${plan.allowed}`
      ledger.status = 'waiting'
      ledger.reason = reason
      ledger.reasonI18n = { code: 'workflow.budget-exhausted', values: { limit: String(plan.limit), allowed: String(plan.allowed) } }
      ledger.updatedAt = at
      await writeRuntimeJson(store, ledgerRel, ledger)
      report.status = 'waiting'
      report.waiting = reason
      report.waitingNodeId = node.id
      return { report, goalChanged }
    }
    const reservation = reserveAttemptInState(ledger, {
      id: action.key, nodeId: node.id, kind: 'worker', tokens: 0, now: at,
    })
    if (!reservation.ok) {
      const reason = `预算用尽：${reservation.limit} 已达到 ${reservation.allowed}`
      ledger.status = 'waiting'
      ledger.reason = reason
      ledger.reasonI18n = { code: 'workflow.budget-exhausted',
        values: { limit: String(reservation.limit), allowed: String(reservation.allowed) } }
      ledger.updatedAt = at
      await writeRuntimeJson(store, ledgerRel, ledger)
      report.status = 'waiting'
      report.waiting = reason
      report.waitingNodeId = node.id
      return { report, goalChanged }
    }
    const deterministicId = legacyWorkflowTicketIdOf(action.key)
    let ticket = Object.values(isObject(liveDoc.tickets) ? liveDoc.tickets : {}).find(entry => isObject(entry)
      && (entry.id === deterministicId || entry.workflow?.key === action.key))
    if (!ticket) {
      const deliverable = node.deliverable === 'change' ? 'change' : 'report'
      const implementNode = nodes.find(entry => entry?.taskRole === 'implement')
      const implementTicket = implementNode?.ticketId ? liveDoc.tickets?.[implementNode.ticketId] : undefined
      const directedDeployment = node.taskRole === 're-verify' && implementTicket?.status === 'deployed'
        ? deploymentBindingOf(implementTicket.links?.deployment) : null
      ticket = buildTicketRecord({
        config, ticketId: deterministicId,
        title: `${String(goal.title ?? goal.objective ?? goal.id).slice(0, 80)} · ${node.lifecycleStage ?? node.id}`,
        body: `工作流节点 ${node.id}：按节点任务执行，产物与结论写进结果目录。`,
        repoId: goal.repo ?? goal.repoId, goalId: goal.id, channelId: goal.chatId, deliverable,
        workflow: {
          key: action.key, goalId: goal.id, nodeId: node.id, attempt: action.attempt, inputDigest: attemptDigest,
          ...(directedDeployment ? { deploymentKey: directedDeployment.key } : {}),
          taskRole: node.taskRole ?? node.id, lifecycleStage: node.lifecycleStage ?? '', deliverable,
          independent: node.independent === true,
        },
        origin: { goalId: goal.id, nodeId: node.id, actionKey: action.key },
        at,
      })
      appendTicket(liveDoc, ticket)
      liveChanged = true
      report.dispatched.push({ nodeId: node.id, ticketId: ticket.id, actionKey: action.key, attempt: action.attempt })
    }
    const intention = plan.intention ?? (Array.isArray(ledger.intentions) ? ledger.intentions : [])
      .find(entry => entry?.key === action.key)
    intention.status = 'created'
    intention.ticketId = ticket.id
    intention.updatedAt = at
    const bound = bindAttemptInState(ledger, {
      id: action.key, goalId: goal.id, nodeId: node.id, ticketId: ticket.id, now: at,
    })
    if (!bound.ok) {
      settleAttemptInState(ledger, { id: action.key, outcome: 'released', goalId: goal.id, nodeId: node.id, now: at })
      const reason = `工单绑定核对失败：${String(bound.detail ?? bound.reason ?? '身份冲突')}`
      Object.assign(node, { status: 'failed', retry: false, updatedAt: at,
        lastError: { class: 'environment', reason } })
      ledger.status = 'waiting'
      ledger.reason = reason
      delete ledger.reasonI18n
      ledger.updatedAt = at
      if (liveChanged) await writeRuntimeJson(store, 'live-state.json', liveDoc)
      await writeRuntimeJson(store, ledgerRel, ledger)
      report.status = 'waiting'
      report.waiting = reason
      report.waitingNodeId = node.id
      return { report, goalChanged }
    }
    const priorTicketId = node.ticketId && node.ticketId !== ticket.id ? node.ticketId : (node.previousTicketId ?? null)
    Object.assign(node, {
      status: 'dispatching', attempt: action.attempt, ticketId: ticket.id, inputDigest: attemptDigest, updatedAt: at,
      ...(priorTicketId ? { previousTicketId: priorTicketId } : {}),
      attemptIds: [...new Set([...(Array.isArray(node.attemptIds) ? node.attemptIds : []), action.key])],
    })
    ledger.updatedAt = at
    ledgerChanged = true
    if (liveChanged) await writeRuntimeJson(store, 'live-state.json', liveDoc)
    if (ledgerChanged) await writeRuntimeJson(store, ledgerRel, ledger)
    if (typeof execute === 'function' && String(ticket.status ?? '') === 'queued') {
      let raw
      try {
        raw = await execute({ ticket: { ...ticket }, goal, node, actionKey: action.key, attempt: action.attempt, ticketId: ticket.id })
      } catch (error) {
        const failedAt = new Date().toISOString()
        const reason = `旧执行器调用异常，启动/退出结果未知：${String(error?.message ?? error).slice(0, 160)}`
        settleAttemptInState(ledger, { id: action.key, outcome: 'unknown',
          goalId: goal.id, nodeId: node.id, ticketId: ticket.id, now: failedAt })
        intention.status = 'failed'
        intention.updatedAt = failedAt
        Object.assign(node, { status: 'waiting-external', retry: false, updatedAt: failedAt,
          lastError: { class: 'environment', code: 'legacy-executor-unconfirmed', reason } })
        ledger.status = 'waiting'
        ledger.reason = reason
        delete ledger.reasonI18n
        ledger.updatedAt = failedAt
        await writeRuntimeJson(store, ledgerRel, ledger)
        report.status = 'waiting'
        report.waiting = reason
        report.waitingNodeId = node.id
        return { report, goalChanged }
      }
      if (isObject(raw) && typeof raw.status === 'string') {
        let settled, runPlan
        try {
          settled = normalizeSettlementOutcome(raw)
          const runId = settlementRunIdOf(ticket, settled)
          if (settled.usage && !runId) {
            throw commandFailure('KERNEL_LEGACY_TICKET_INVALID', '旧工单结果携带 usage 但缺少可解析的 runId', 400)
          }
          runPlan = planSettlementRun(liveDoc, ticket, settled, runId)
        }
        catch (error) {
          report.waiting = String(error?.message ?? error).slice(0, 200)
          report.waitingNodeId = node.id
          return { report, goalChanged }
        }
        applySettlementRun(liveDoc, runPlan)
        applySettlementOutcome(ticket, settled, new Date().toISOString())
        await writeRuntimeJson(store, 'live-state.json', liveDoc)
        const entry = report.dispatched.find(item => item.ticketId === ticket.id)
        if (entry) { entry.executed = true; entry.status = ticket.status }
        else report.dispatched.push({ nodeId: node.id, ticketId: ticket.id, actionKey: action.key, attempt: action.attempt, reused: true, executed: true, status: ticket.status })
        continue
      }
    }
    if (String(ticket.status ?? '') !== 'queued') continue
    report.status = String(ledger.status ?? '')
    report.waiting = `工单 ${ticket.id} 当前 ${ticket.status}`
    report.waitingNodeId = node.id
    return { report, goalChanged }
  }
  report.waiting = report.waiting ?? '兼容状态机推进达到单次步数上限'
  return { report, goalChanged }
}

/**
 * Advance migrated legacy workflow goals one bounded pass loop each, in the kernel-owned working copy. Only workflow
 * ledgers are advanced; plain legacy goal rounds remain with the old Engine. No ticket is dispatched while the old
 * live.json says paused/pausedDispatch.
 * @param {{ store?: any, execute?: Function|null, programDeps?: any, maxPasses?: number }} [options]
 */
async function advanceLegacyRuntimeLocked(options = {}) {
  const { store, execute = null, programDeps = {} } = options
  const maxPasses = Number.isSafeInteger(options.maxPasses) && options.maxPasses > 0
    ? Math.min(32, options.maxPasses) : 8
  await ensureLegacyRuntime({ store })
  const config = loadLiveConfig(runtimeStateDir(store)).config
  const paused = config.paused === true || config.pausedDispatch === true
  const goalsDoc = await readRuntimeJson(store, 'goals.json') ?? { version: 1, next: 1, goals: [], pending: {} }
  if (!Array.isArray(goalsDoc.goals)) goalsDoc.goals = []
  const liveDoc = await readRuntimeJson(store, 'live-state.json') ?? { schemaVersion: 1, tickets: {}, ticketOrder: [], runs: [] }
  if (!isObject(liveDoc.tickets)) liveDoc.tickets = {}
  await refreshHandoffLedgers(store, liveDoc)
  const results = []
  let goalsChanged = false
  const tickets = Object.values(isObject(liveDoc.tickets) ? liveDoc.tickets : {})
  const runs = Array.isArray(liveDoc.runs) ? liveDoc.runs : []
  const repos = Array.isArray(config.repos) ? config.repos : []
  for (const goal of goalsDoc.goals) {
    if (!isObject(goal)) continue
    if (!isObject(goal.workflowRef)) {
      const tick = legacyGoalTick({ goal, tickets, runs, repos, at: new Date().toISOString() })
      if (tick.changed) goalsChanged = true
      if (tick.status) results.push({ goalId: goal.id, kind: 'legacy-goal', ...tick.status, changed: tick.changed === true })
      continue
    }
    if (goal.stopped === true || ['done', 'queued', 'stopped'].includes(String(goal.state ?? ''))) continue
    const ledger = await readRuntimeJson(store, `workflow/${goal.id}/state.json`)
    if (!isObject(ledger)) {
      results.push({ goalId: goal.id, skipped: 'ledger-missing', status: null })
      continue
    }
    if (ledger.status === 'completed') {
      if (goal.state !== 'done') {
        await markGoalDone(goalsDoc, goal, String(ledger.endpoint ?? 'completed'), new Date().toISOString())
        goalsChanged = true
      }
      results.push({ goalId: goal.id, status: 'completed', completed: true, endpoint: String(ledger.endpoint ?? 'completed'),
        dispatched: [], completedNodes: [], failedNodes: [], waiting: null, waitingNodeId: null })
      continue
    }
    if (tokenOnlyWait(ledger)) {
      ledger.status = 'active'
      delete ledger.reason
      delete ledger.reasonI18n
      delete ledger.blockedReason
      delete ledger.blockedReasonI18n
      await writeRuntimeJson(store, `workflow/${goal.id}/state.json`, ledger)
    }
    if (ledger.status !== 'active') {
      const handoffUnknown = ledger.reasonI18n?.code === 'workflow.handoff-unknown'
        || isObject(ledger.handoff) || (Array.isArray(ledger.nodes) && ledger.nodes.some(node => isObject(node) && node.handoffUnknown))
      results.push({ goalId: goal.id, status: String(ledger.status ?? ''), skipped: true,
        ...(handoffUnknown ? { waiting: { reason: 'workflow.handoff-unknown',
          message: '旧控制者在飞接管：状态未知，需人工核对或迟到确认' },
        dispatched: [], completedNodes: [], failedNodes: [] } : {}) })
      continue
    }
    if (!Array.isArray(ledger.nodes)) ledger.nodes = []
    const { report, goalChanged } = await advanceGoal({
      store, config, goal, goalsDoc, liveDoc, ledger, execute, programDeps, paused, maxPasses,
    })
    if (goalChanged) goalsChanged = true
    results.push(report)
  }
  const promoted = promoteQueuedLegacyGoals({ goals: goalsDoc.goals, at: new Date().toISOString() })
  if (promoted.changed) {
    goalsChanged = true
    for (const id of promoted.promoted) {
      results.push({ goalId: id, kind: 'legacy-goal', promoted: true, state: 'active' })
    }
  }
  if (goalsChanged) await writeRuntimeJson(store, 'goals.json', goalsDoc)
  const totals = results.reduce((sum, entry) => ({
    dispatched: sum.dispatched + (entry.dispatched?.length ?? 0),
    completed: sum.completed + (entry.completed === true ? 1 : 0),
    completedNodes: sum.completedNodes + (entry.completedNodes?.length ?? 0),
    failedNodes: sum.failedNodes + (entry.failedNodes?.length ?? 0),
  }), { dispatched: 0, completed: 0, completedNodes: 0, failedNodes: 0 })
  return {
    ok: true, schema: LEGACY_RUNTIME_SCHEMA, paused,
    goals: results,
    counts: { goals: results.length, ...totals, waiting: results.filter(entry => entry.waiting && !entry.completed).length },
  }
}
