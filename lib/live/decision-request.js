/**
 * Unified request identity + idempotency/competition guard for target decisions.
 *
 * Every group reply, panel action and API call normalizes to:
 *   { version: 1, goalId, action, snapshot, contentDigest, requestKey }
 * `contentDigest` hashes only normalized decision semantics (goal, action, snapshot + trimmed decision fields);
 * actor/source/channel/message/transport metadata are excluded so the same intent from different entries collides
 * on the same key, while the operator and source always come from the server's trusted context.
 *
 * The guard stores committed requests in `decision-requests.json` inside the stateDir. Its read-check-write runs
 * under the cross-process decision lock (decision-lock.js), so a request key can commit once and every later
 * caller gets the first receipt (same content) or a 409 conflict/cross-goal rejection (different content/goal).
 * Rejections/conflicts are appended to the stale-decision archive with unified fields and never touch the ledger.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { mkdir, readFile } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { join, resolve } from 'node:path'
import { renameDurable, writeFileDurable } from './durable.js'
import { StaleDecisionArchive, staleDigest, staleReasonText } from './stale-decision.js'
import { withDecisionLock } from './decision-lock.js'

export const DECISION_REQUESTS_FILE = 'decision-requests.json'
export const DECISION_REQUEST_VERSION = 1

const guardContext = new AsyncLocalStorage()

/** Trusted decision context of the guarded apply callback (used by ledger staleReject to enrich archive rows). */
export function currentDecisionContext() {
  return guardContext.getStore() ?? null
}

/**
 * @param {number} status @param {string} message
 * @param {{code?: string, values?: any}} [options]
 */
export function decisionError(status, message, { code, values } = {}) {
  const error = /** @type {any} */ (new Error(message))
  error.httpStatus = status
  error.code = code ?? 'decision.rejected'
  error.i18n = { code: error.code, ...(values ? { values } : {}) }
  return error
}

const ACTION_ALIASES = new Map([
  ['confirm-ac', 'ac.confirm'], ['ac.confirm', 'ac.confirm'],
  ['workflow.confirm', 'contract.confirm'], ['contract.confirm', 'contract.confirm'],
  ['workflow.bind-candidate', 'candidate.bind'], ['bind-candidate', 'candidate.bind'], ['candidate.bind', 'candidate.bind'],
  ['workflow.decide', 'workflow.exception'], ['workflow.exception', 'workflow.exception'], ['exception', 'workflow.exception'],
  ['workflow.accept', 'workflow.accept'], ['accept', 'workflow.accept'],
  ['workflow.resolve-finding', 'finding.resolve'], ['finding.resolve', 'finding.resolve'], ['resolve-finding', 'finding.resolve'],
  ['workflow.node', 'workflow.node'], ['node.action', 'workflow.node'],
  ['plan.adopt', 'plan.adopt'], ['adopt', 'plan.adopt'],
  ['plan.reject', 'plan.reject'], ['reject', 'plan.reject'],
  ['plan.revise', 'plan.revise'], ['revise', 'plan.revise'],
  ['workflow.reconcile-program', 'program.reconcile'], ['program.reconcile', 'program.reconcile'],
  ['workflow.reconcile-run', 'run.reconcile'], ['run.reconcile', 'run.reconcile'],
  ['workflow.validation.import', 'validation.import'], ['validation.import', 'validation.import'],
  ['workflow.slot', 'slot.confirm'], ['slot.confirm', 'slot.confirm'],
  ['workflow.signoff', 'signoff.confirm'], ['signoff.confirm', 'signoff.confirm'],
])

export function normalizeDecisionAction(action) {
  const raw = String(action ?? '').trim().toLowerCase()
  return ACTION_ALIASES.get(raw) ?? raw
}

const TRANSPORT_KEYS = new Set([
  'actor', 'actorId', 'source', 'channelId', 'channelType', 'messageId', 'messageKey', 'eventId', 'msgId',
  'requestId', 'requestKey', 'idempotencyKey', 'goalId', 'targetGoalId', 'peer', 'fromUid', 'at', 'timestamp',
  'receivedAt', 'action', 'replyCode', 'decisionIdentity', 'identity',
])

const textOf = value => (value === undefined || value === null ? undefined : String(value))
const numOf = value => {
  if (value === undefined || value === null || value === '') return undefined
  const number = Number(value)
  return Number.isFinite(number) ? number : undefined
}
const snapshotText = value => (value === undefined || value === null ? undefined : String(value).trim())

function compact(object) {
  const out = {}
  for (const [key, value] of Object.entries(object)) {
    if (value !== undefined) out[key] = value
  }
  return out
}

/** @param {any} value @returns {any} */
function cleanValue(value) {
  if (value === undefined) return undefined
  if (value === null) return null
  if (typeof value === 'string') return value.trim()
  if (typeof value !== 'object') return value
  if (Array.isArray(value)) {
    return value.map(cleanValue).filter(item => item !== undefined)
  }
  const out = {}
  for (const key of Object.keys(value).sort()) {
    if (TRANSPORT_KEYS.has(key)) continue
    const next = cleanValue(value[key])
    if (next !== undefined) out[key] = next
  }
  return out
}

/** Action-specific snapshot of the target state the decision was made against.
 * @param {string} action @param {any} [payload] @returns {any} */
export function decisionSnapshot(action, payload = {}) {
  const input = payload && typeof payload === 'object' ? payload : {}
  const normalized = normalizeDecisionAction(action)
  const revision = numOf(input.expectedRevision ?? input.expectedContractRevision
    ?? input.contractRevision ?? input.revision ?? input.expectedPlanRevision)
  const target = snapshotText(input.expectedTarget)
  if (normalized === 'ac.confirm') {
    return compact({
      contractRevision: revision,
      target,
      acId: snapshotText(input.acId)?.toUpperCase(),
    })
  }
  if (normalized === 'contract.confirm') {
    return compact({
      contractRevision: revision,
      target: input.expectedTarget !== undefined ? snapshotText(input.expectedTarget) : undefined,
      candidateId: snapshotText(input.target) || snapshotText(input.candidateId),
    })
  }
  if (normalized === 'candidate.bind') {
    return compact({
      contractRevision: revision,
      target,
      candidateId: snapshotText(input.candidateId ?? input.candidate),
    })
  }
  if (normalized === 'finding.resolve') {
    return compact({
      contractRevision: revision,
      target,
      findingId: snapshotText(input.findingId),
      findingDigest: snapshotText(input.expectedFindingDigest),
    })
  }
  if (normalized === 'workflow.exception') {
    return compact({
      contractRevision: revision,
      target,
      acId: snapshotText(input.acId)?.toUpperCase(),
      failureDigest: snapshotText(input.expectedFailureDigest),
    })
  }
  if (normalized === 'workflow.accept') {
    return compact({
      contractRevision: revision,
      target,
      acceptanceDigest: snapshotText(input.expectedAcceptanceDigest),
    })
  }
  if (normalized === 'workflow.node') {
    return compact({
      contractRevision: revision,
      target,
      nodeId: snapshotText(input.nodeId),
      nodeAction: snapshotText(input.action ?? input.nodeAction),
    })
  }
  if (normalized === 'ac.evidence') {
    return compact({
      contractRevision: revision,
      target,
      acId: snapshotText(input.acId)?.toUpperCase(),
    })
  }
  if (normalized === 'plan.adopt' || normalized === 'plan.reject' || normalized === 'plan.revise') {
    return compact({
      planId: snapshotText(input.planId),
      planRevision: numOf(input.revision ?? input.planRevision ?? input.expectedRevision),
      replyCode: snapshotText(input.replyCode)?.toUpperCase(),
      target: input.target !== undefined ? snapshotText(input.target)
        : input.expectedTarget !== undefined ? snapshotText(input.expectedTarget) : undefined,
    })
  }
  if (normalized === 'program.reconcile') {
    return compact({
      contractRevision: revision,
      target,
      slotId: snapshotText(input.slotId),
      outcome: snapshotText(input.outcome),
    })
  }
  if (normalized === 'run.reconcile') {
    const hasSnapshot = input.expectedSnapshot !== undefined || input.snapshot !== undefined
    return compact({
      contractRevision: revision,
      target,
      slotId: snapshotText(input.slotId),
      outcome: snapshotText(input.outcome),
      snapshotDigest: hasSnapshot ? staleDigest(cleanValue(input.expectedSnapshot !== undefined ? input.expectedSnapshot : input.snapshot)) : undefined,
    })
  }
  if (normalized === 'validation.import') {
    const inputs = Array.isArray(input.records) ? input.records : Array.isArray(input.inputs) ? input.inputs : []
    return compact({
      contractRevision: numOf(input.expectedRevision ?? input.expectedContractRevision ?? input.contractRevision),
      target: input.expectedTarget !== undefined ? snapshotText(input.expectedTarget) : undefined,
      recordsDigest: inputs.length ? staleDigest(inputs.map(item => cleanValue(item)?? null)) : undefined,
    })
  }
  if (normalized === 'wait.resolve') {
    return compact({
      action: snapshotText(input.action),
      cycleId: snapshotText(input.cycleId),
      snapshotHash: snapshotText(input.snapshotHash),
      planId: snapshotText(input.planId),
      planRevision: numOf(input.planRevision),
      target: input.target !== undefined ? snapshotText(input.target)
        : input.expectedTarget !== undefined ? snapshotText(input.expectedTarget) : undefined,
    })
  }
  // Generic target decisions: keep only explicit snapshot fields, never raw transport metadata.
  const pick = ['contractRevision', 'target', 'candidateId', 'planId', 'planRevision', 'replyCode',
    'findingId', 'findingDigest', 'failureDigest', 'acceptanceDigest', 'nodeId', 'acId']
  const out = {}
  if (revision !== undefined) out.contractRevision = revision
  for (const field of pick) {
    const source = field === 'contractRevision' ? input.expectedRevision : input[field] ?? (field === 'findingDigest' ? input.expectedFindingDigest : undefined)
    if (source === undefined || source === null || source === '') continue
    if (field === 'contractRevision') continue
    out[field] = typeof source === 'number' ? source : (field === 'acId' || field === 'replyCode' ? String(source).trim().toUpperCase() : String(source).trim())
  }
  if (input.expectedTarget !== undefined && out.target === undefined) out.target = snapshotText(input.expectedTarget)
  if (input.expectedFindingDigest && out.findingDigest === undefined) out.findingDigest = snapshotText(input.expectedFindingDigest)
  return compact(out)
}

export const FORGED_IDENTITY_FIELDS = ['actor', 'actorId', 'source', 'channelId', 'channelType', 'fromUid', 'peer', 'instanceId', 'runId']

const REQUIRED_SNAPSHOT_FIELDS = {
  'ac.confirm': ['contractRevision', 'target', 'acId'],
  'ac.evidence': ['contractRevision', 'target', 'acId'],
  'contract.confirm': ['contractRevision', 'target', 'candidateId'],
  'candidate.bind': ['contractRevision', 'target', 'candidateId'],
  'finding.resolve': ['contractRevision', 'target', 'findingId', 'findingDigest'],
  'workflow.exception': ['contractRevision', 'target', 'acId', 'failureDigest'],
  'workflow.accept': ['contractRevision', 'target', 'acceptanceDigest'],
  'workflow.node': ['contractRevision', 'target', 'nodeId', 'nodeAction'],
  'plan.adopt': ['planId', 'planRevision'],
  'plan.reject': ['planId', 'planRevision'],
  'plan.revise': ['planId', 'planRevision'],
  'program.reconcile': ['contractRevision', 'target', 'slotId', 'outcome'],
  'run.reconcile': ['contractRevision', 'target', 'slotId', 'outcome', 'snapshotDigest'],
  'validation.import': ['contractRevision', 'target', 'recordsDigest'],
  'wait.resolve': ['action', 'cycleId', 'snapshotHash'],
}

/** @param {any} payload @param {string[]} [trusted] */
export function forgedIdentityFields(payload, trusted = []) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return []
  const allowed = new Set(Array.isArray(trusted) ? trusted : [])
  return FORGED_IDENTITY_FIELDS.filter(field => Object.prototype.hasOwnProperty.call(payload, field)
    && payload[field] !== undefined && !allowed.has(field))
}

/** @param {string} action @param {any} snapshot */
export function missingSnapshotFields(action, snapshot) {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return ['snapshot']
  const normalized = normalizeDecisionAction(action)
  const required = REQUIRED_SNAPSHOT_FIELDS[normalized] ?? []
  const missing = []
  for (const field of required) {
    const value = snapshot[field]
    if (value === undefined || value === null) { missing.push(field); continue }
    if (field === 'target' || field === 'contractRevision' || field === 'planRevision') continue
    if (typeof value === 'string' && value.trim() === '') missing.push(field)
  }
  if (!required.length && !Object.keys(snapshot).length) missing.push('snapshot')
  return missing
}

/** @param {any} goalId @param {string} action @param {any} snapshot @param {any} payload @returns {any} */
function decisionContent(goalId, action, snapshot, payload) {
  const cleaned = cleanValue(payload ?? {}) ?? {}
  // The top-level action/snapshot already canonicalize these fields; remove duplicate raw aliases from content.
  delete cleaned.expectedRevision
  delete cleaned.expectedContractRevision
  delete cleaned.expectedTarget
  delete cleaned.expectedFindingDigest
  delete cleaned.expectedFailureDigest
  delete cleaned.expectedAcceptanceDigest
  delete cleaned.contractRevision
  delete cleaned.revision
  delete cleaned.replyCode
  delete cleaned.acId
  delete cleaned.nodeId
  delete cleaned.candidateId
  delete cleaned.findingId
  return { goalId: String(goalId ?? ''), action, snapshot, input: cleaned }
}

/**
 * Build the unified decision identity. `snapshot` may be supplied explicitly; otherwise it is derived from the
 * action and payload. `contentDigest` excludes actor/source/channel/message/transport metadata.
 * @param {{goalId?: string, action?: string, requestKey?: string, payload?: any, snapshot?: any}} [input]
 */
export function buildDecisionIdentity({ goalId, action, requestKey, payload = {}, snapshot } = {}) {
  const normalizedAction = normalizeDecisionAction(action)
  const resolvedSnapshot = snapshot && typeof snapshot === 'object'
    ? cleanValue(snapshot) : decisionSnapshot(normalizedAction, payload)
  const contentDigest = staleDigest(decisionContent(goalId, normalizedAction, resolvedSnapshot, payload))
  return {
    version: DECISION_REQUEST_VERSION,
    goalId: String(goalId ?? ''),
    action: normalizedAction,
    snapshot: resolvedSnapshot,
    contentDigest,
    requestKey: String(requestKey ?? '').trim(),
  }
}

function registryFile(stateDir) {
  return resolve(join(stateDir, DECISION_REQUESTS_FILE))
}

async function readRegistry(stateDir) {
  const file = registryFile(stateDir)
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'))
    if (parsed && typeof parsed === 'object' && parsed.schemaVersion === DECISION_REQUEST_VERSION
      && Array.isArray(parsed.entries)) return parsed
  } catch (error) {
    if (error && error.code !== 'ENOENT') throw error
  }
  return { schemaVersion: DECISION_REQUEST_VERSION, entries: [] }
}

/** Read-only receipt lookup. A damaged registry is unknown, never proof that a request was not applied. */
export async function decisionRequestStatus(stateDir, goalId, requestKey) {
  let text
  try { text = await readFile(registryFile(stateDir), 'utf8') }
  catch (error) { if (error?.code === 'ENOENT') return { status: 'absent' }; throw error }
  let parsed
  try { parsed = JSON.parse(text) } catch { throw decisionError(409, '请求回执台账不可读', { code: 'decision.pending' }) }
  if (parsed?.schemaVersion !== DECISION_REQUEST_VERSION || !Array.isArray(parsed.entries)) {
    throw decisionError(409, '请求回执台账结构不可核对', { code: 'decision.pending' })
  }
  const entry = parsed.entries.find(row => row?.requestKey === requestKey)
  if (!entry) return { status: 'absent' }
  if (entry.goalId !== goalId || !['pending', 'committed'].includes(entry.status)) {
    throw decisionError(409, '请求回执归属或状态不可核对', { code: 'decision.pending' })
  }
  return { status: entry.status, action: entry.action }
}

async function writeRegistry(stateDir, state) {
  await mkdir(resolve(stateDir), { recursive: true })
  const file = registryFile(stateDir)
  const temp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  await writeFileDurable(temp, JSON.stringify(state))
  await renameDurable(temp, file)
}

function jsonClone(value) {
  if (value === undefined) return null
  try { return JSON.parse(JSON.stringify(value)) } catch { return null }
}

function markReplayed(result, identity, entry) {
  if (result && typeof result === 'object' && !Array.isArray(result)) {
    const next = { ...result, replayed: true, decisionRequest: identity }
    if (next.outcome === 'applied') next.outcome = 'replayed'
    if (next.receipt && typeof next.receipt === 'object' && !Array.isArray(next.receipt)) {
      next.receipt = { ...next.receipt, replayed: true }
    }
    return next
  }
  return { value: result, replayed: true, decisionRequest: identity }
}

function attachIdentity(result, identity) {
  if (result && typeof result === 'object' && !Array.isArray(result)) {
    return { ...result, decisionRequest: identity }
  }
  return { value: result, decisionRequest: identity }
}

async function archiveRejection(archive, input) {
  if (!archive || typeof archive.append !== 'function') return null
  const snapshot = input.identity?.snapshot ?? {}
  const version = compact({
    contractRevision: snapshot.contractRevision,
    target: snapshot.target,
    planId: snapshot.planId,
    planRevision: snapshot.planRevision,
    candidateId: snapshot.candidateId,
  })
  const reasonCode = input.reasonCode
  const requestKey = input.identity?.requestKey ?? input.requestKey ?? ''
  const requestId = requestKey || input.archiveRef || ''
  try {
    return await archive.append({
      scope: input.scope ?? 'goal',
      goalId: input.goalId,
      target: snapshot.target ?? '',
      version,
      currentVersion: input.currentVersion ?? {},
      inputKind: input.action || input.identity?.action || 'decision',
      requestId,
      messageId: input.messageId,
      payload: {
        action: input.identity?.action ?? input.action ?? '',
        contentDigest: input.identity?.contentDigest ?? '',
        snapshot,
        ...(input.entry ? { committedGoalId: input.entry.goalId, committedAction: input.entry.action } : {}),
      },
      requestKey,
      action: input.identity?.action ?? input.action ?? '',
      contentDigest: input.identity?.contentDigest ?? '',
      reasonCode,
      reason: input.reason ?? staleReasonText(reasonCode),
      source: input.source ?? 'decision-guard',
      arrivedAt: new Date().toISOString(),
    })
  } catch {
    return null
  }
}

/**
 * Guard one decision request inside the serial boundary of `stateDir`.
 * Fail-closed: a missing requestKey, missing action snapshot, or forged identity field is rejected (409) and archived
 * before any domain write. Same key + same goal/action/digest returns the first committed result with `replayed: true`
 * even after the domain snapshot advanced. A pending entry (crash between registration and commit) is reconciled once
 * inside the lock before a fresh write is allowed. Rejections append to the stale archive; committed entries are never
 * overwritten.
 * @param {any} options
 */
export async function guardDecision(options = {}) {
  const {
    stateDir, goalId, action, payload = {}, requestKey: rawKey, snapshot,
    archive = stateDir ? new StaleDecisionArchive({ stateDir }) : null,
    scope = 'goal', source = 'panel', messageId, currentVersion,
    conflictCode = 'decision.request-conflict', crossGoalCode = 'decision.cross-goal',
    mismatchCode = 'decision.goal-mismatch',
    conflictMessage, trustedIdentityFields = [],
    apply, replay, replayCommitted = false, reconcile,
  } = options
  const normalizedAction = normalizeDecisionAction(action)
  const requestKey = String(rawKey ?? payload?.requestKey ?? payload?.requestId ?? '').trim()
  const forged = forgedIdentityFields(payload, trustedIdentityFields)
  const identityFor = key => buildDecisionIdentity({ goalId, action: normalizedAction, payload, requestKey: key, snapshot })
  if (forged.length) {
    const identity = identityFor(requestKey)
    await archiveRejection(archive, {
      scope, goalId, source, messageId, identity, action: normalizedAction, requestKey,
      archiveRef: `forged:${identity.contentDigest.slice(0, 16)}`,
      reasonCode: 'forged-identity', reason: '请求身份或来源无效，已拒绝',
    })
    throw decisionError(409, '请求身份或来源无效，已拒绝', { code: 'decision.forged-identity' })
  }
  if (!requestKey) {
    const identity = identityFor('')
    await archiveRejection(archive, {
      scope, goalId, source, messageId, identity, action: normalizedAction, requestKey: '',
      archiveRef: `missing-key:${identity.contentDigest.slice(0, 16)}`,
      reasonCode: 'request-key-missing', reason: '缺少稳定的决定请求键，已拒绝',
    })
    throw decisionError(409, '缺少决定请求键，已拒绝', { code: 'decision.request-key-required' })
  }
  if (typeof requestKey !== 'string' || requestKey.length > 200) {
    throw decisionError(409, '决定请求键无效，已拒绝', { code: 'decision.request-key-invalid' })
  }
  const declaredGoal = payload?.goalId ?? payload?.targetGoalId ?? payload?.decisionIdentity?.goalId
  if (declaredGoal !== undefined && declaredGoal !== null && String(declaredGoal) !== String(goalId)) {
    const identity = identityFor(requestKey)
    await archiveRejection(archive, {
      scope, goalId, source, messageId,
      identity, action: normalizedAction, requestKey,
      reasonCode: 'goal-mismatch', reason: '请求目标与路由目标不一致',
    })
    throw decisionError(409, '请求目标与路由目标不一致，已拒绝', { code: mismatchCode })
  }
  const identity = identityFor(requestKey)
  if (!stateDir) {
    await archiveRejection(archive, {
      scope, goalId, source, messageId, identity, action: normalizedAction, requestKey,
      reasonCode: 'guard-unavailable', reason: '决定守卫不可用，已拒绝',
    })
    throw decisionError(409, '决定守卫不可用：缺少状态目录', { code: 'decision.guard-unavailable' })
  }
  if (typeof apply !== 'function') throw decisionError(400, '缺少决定执行器', { code: 'decision.apply-required' })
  return withDecisionLock(stateDir, async () => {
    const state = /** @type {any} */ (await readRegistry(stateDir))
    const existing = state.entries.find(entry => entry.requestKey === requestKey)
    if (existing) {
      if (String(existing.goalId) !== String(goalId)) {
        await archiveRejection(archive, {
          scope, goalId, source, messageId, identity, action: normalizedAction, requestKey,
          entry: existing, reasonCode: 'cross-goal',
          reason: `请求键已绑定目标 ${existing.goalId}，不能跨目标重放`,
        })
        throw decisionError(409, `请求键 ${requestKey} 已绑定其他目标，不能跨目标重放`, { code: crossGoalCode })
      }
      if (existing.contentDigest !== identity.contentDigest || existing.action !== identity.action) {
        await archiveRejection(archive, {
          scope, goalId, source, messageId, identity, action: normalizedAction, requestKey,
          entry: existing, reasonCode: 'request-conflict',
          reason: staleReasonText('stale-archive-conflict'),
        })
        throw decisionError(409,
          conflictMessage ?? `请求内容不同：requestId ${requestKey} 已经用在不同的节点动作或决定`, { code: conflictCode })
      }
      if (existing.status === 'committed') {
        if (replayCommitted && typeof replay === 'function') {
          const attempted = await replay(existing)
          if (attempted !== undefined) return markReplayed(attempted, identity, existing)
        }
        return markReplayed(existing.result, identity, existing)
      }
      if (existing.status === 'pending') {
        // Crash recovery: reconcile against the authoritative domain ledger first. `committed` with the stored result
        // returns the first outcome; `absent` means the domain write never happened and the request may be applied.
        try {
          const original = existing.request ?? payload
          let resolution
          if (typeof reconcile === 'function') {
            resolution = await reconcile(existing, { identity, requestKey, goalId: String(goalId), action: normalizedAction, payload: original })
          } else if (typeof replay === 'function') {
            resolution = { status: 'committed', result: await replay(existing) }
          } else {
            resolution = { status: 'committed', result: await guardContext.run({
              identity, snapshot: identity.snapshot, archive, source, messageId, goalId: String(goalId),
              action: normalizedAction, requestKey,
            }, () => apply(original)) }
          }
          const status = resolution?.status
          if (status === 'absent') {
            state.entries = state.entries.filter(row => row !== existing)
            await writeRegistry(stateDir, state)
          } else if (status === 'committed' && Object.prototype.hasOwnProperty.call(resolution, 'result')) {
            const attempted = resolution.result
            existing.status = 'committed'
            existing.committedAt = new Date().toISOString()
            existing.result = jsonClone(attempted)
            existing.decisionId = attempted?.id ?? attempted?.record?.id ?? attempted?.decision?.id ?? attempted?.receipt?.id ?? null
            existing.receiptId = attempted?.receipt?.id ?? attempted?.receiptId ?? attempted?.id ?? null
            try { await writeRegistry(stateDir, state) } catch {}
            return markReplayed(attempted, identity, existing)
          } else {
            throw new Error('领域台账未能确认请求结果')
          }
        } catch (error) {
          await archiveRejection(archive, {
            scope, goalId, source, messageId, identity, action: normalizedAction, requestKey,
            entry: existing, reasonCode: 'pending-reconcile-failed', reason: '请求待对账且无法确认是否已生效',
          }).catch(() => {})
          throw decisionError(409, `请求 ${requestKey} 待对账：${error instanceof Error ? error.message : '请稍后重试'}`,
            { code: 'decision.pending' })
        }
      }
    }
    const missing = missingSnapshotFields(normalizedAction, identity.snapshot)
    if (missing.length) {
      await archiveRejection(archive, {
        scope, goalId, source, messageId, identity, action: normalizedAction, requestKey,
        reasonCode: 'snapshot-missing', reason: `决定缺少必需的目标快照字段：${missing.join('、')}`,
      })
      throw decisionError(409, `决定缺少必需的目标快照字段：${missing.join('、')}`, { code: 'decision.snapshot-missing' })
    }
    const entry = /** @type {any} */ ({
      requestKey,
      goalId: String(goalId),
      action: normalizedAction,
      contentDigest: identity.contentDigest,
      identity,
      request: jsonClone(payload),
      status: 'pending',
      createdAt: new Date().toISOString(),
    })
    state.entries.push(entry)
    await writeRegistry(stateDir, state)
    let result
    try {
      result = await guardContext.run({
        identity, snapshot: identity.snapshot, archive, source, messageId, goalId: String(goalId), action: normalizedAction, requestKey,
      }, apply)
    } catch (error) {
      // Keep the persisted pending entry: a domain write may already have happened before the error/crash, so the
      // next attempt must reconcile against the ledger instead of deleting evidence of an effective decision.
      // A pre-write rejection (decisionNotApplied) or a domain-ledger reconciliation reporting `absent` can safely
      // drop the pending registration. A ledger that reports committed keeps pending (the effective write stays
      // registered for replay), and an inconclusive check leaves pending for the next retry.
      if (/** @type {any} */ (error)?.decisionNotApplied === true) {
        state.entries = state.entries.filter(row => row !== entry)
        try { await writeRegistry(stateDir, state) } catch {}
      } else if (typeof reconcile === 'function') {
        try {
          const resolution = await reconcile(entry, {
            identity, requestKey, goalId: String(goalId), action: normalizedAction, payload,
          })
          if (resolution?.status === 'absent') {
            state.entries = state.entries.filter(row => row !== entry)
            await writeRegistry(stateDir, state)
          }
        } catch {}
      }
      throw error
    }
    const cloned = jsonClone(result)
    entry.status = 'committed'
    entry.committedAt = new Date().toISOString()
    entry.result = cloned
    entry.decisionId = result?.id ?? result?.record?.id ?? result?.decision?.id ?? result?.receipt?.id ?? null
    entry.receiptId = result?.receipt?.id ?? result?.receiptId ?? result?.id ?? null
    try {
      await writeRegistry(stateDir, state)
    } catch {
      // The domain decision is effective; the entry stays pending on disk and is reconciled/replayed on retry.
    }
    return attachIdentity(result, identity)
  })
}

export { archiveRejection }
