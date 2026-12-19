/**
 * Structured claims and versioned evidence bindings for collaboration conclusions and node reports.
 * A claim is one of observation / hypothesis / verified / counter-evidence / unknown. A binding pins a file
 * artifact to its submitter, goal, plan and revision, recorded time, sha256 and byte size. Consensus is only
 * "ready" when the independent verification ledger passes every AC AND every bound artifact still matches.
 */
import { createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

export const CLAIM_KINDS = Object.freeze(['observation', 'hypothesis', 'verified', 'counter-evidence', 'unknown'])
export const BINDING_STATES = Object.freeze(['valid', 'stale', 'missing', 'unbound'])

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const textOf = value => (typeof value === 'string' ? value.trim() : '')
const listOf = value => (Array.isArray(value) ? value : [])

/** Error carrying the same shape as coordinationError so the API layer renders it like other coordination errors. */
export function claimError(status, message, code, values) {
  const error = /** @type {any} */ (new Error(message))
  error.httpStatus = status
  error.i18n = { code, ...(values ? { values } : {}) }
  return error
}

/** Resolve an evidence reference to the artifact path it would occupy under stateDir/artifacts. */
export function artifactPathOf(stateDir, ref) {
  const value = textOf(ref)
  if (!value) return null
  if (/^(?:manual|ticket|http|https|test|case|gate|full-verify|message):/i.test(value)) return null
  const relative = value.startsWith('artifact:') ? value.slice('artifact:'.length) : value
  if (!relative || relative.includes('\0')) return null
  if (relative.startsWith('/')) return null
  const root = join(stateDir, 'artifacts')
  const path = join(root, relative)
  if (!path.startsWith(root + '/') && path !== root) return null
  return path
}

function fingerprintOf(path) {
  const info = statSync(path)
  if (!info.isFile() || info.size <= 0) return null
  const bytes = readFileSync(path)
  return { bytes: info.size, sha256: createHash('sha256').update(bytes).digest('hex') }
}

/**
 * Validate and normalize structured claims, binding every claim and evidence entry to the authenticated actor,
 * goal, current plan revision and recorded time. File evidence hashes/bytes are computed fresh at submit time.
 * @param {any[]} raw @param {{now?: string, actor?: any, goalId?: string, planId?: string, planRevision?: number,
 *   stateDir?: string, target?: string, defaultVerifier?: string, strict?: boolean, requireActor?: boolean}} ctx
 */
export function normalizeClaims(raw, ctx = {}) {
  const list = listOf(raw)
  if (!list.length) return { ok: true, claims: [], evidenceBindings: [], errors: [] }
  const at = textOf(ctx.now) || new Date().toISOString()
  const stateDir = ctx.stateDir ?? ''
  const actor = isObject(ctx.actor) ? ctx.actor : null
  const actorId = textOf(actor?.id)
  const requireActor = ctx.requireActor === true
  const operator = actor?.kind === 'local-operator'
  const strict = ctx.strict === true
  const goalId = textOf(ctx.goalId)
  const planId = textOf(ctx.planId)
  const planRevision = Number(ctx.planRevision ?? 0)
  const hasCtxTarget = ctx.target !== undefined && ctx.target !== null
  const ctxTarget = hasCtxTarget ? textOf(ctx.target) : ''
  const errors = []
  const claims = []
  const usedIds = new Set()
  const boundKind = kind => kind === 'hypothesis' || kind === 'counter-evidence' || kind === 'verified'
  list.forEach((entry, index) => {
    const item = isObject(entry) ? entry : {}
    const kind = textOf(item.kind).toLowerCase()
    if (!CLAIM_KINDS.includes(kind)) {
      errors.push({ field: `claims[${index}].kind`, code: 'evidence.claim-kind-invalid' })
      return
    }
    const text = textOf(item.text)
    if (!text) {
      errors.push({ field: `claims[${index}].text`, code: 'evidence.claim-text-required' })
      return
    }
    const claimedInstance = textOf(item.fromInstanceId ?? item.instanceId ?? item.submittedBy?.instanceId ?? item.submittedBy?.id)
    if (requireActor) {
      if (!actorId) {
        errors.push({ field: `claims[${index}].fromInstanceId`, code: 'evidence.identity-required' })
        return
      }
      if (claimedInstance && claimedInstance !== actorId) {
        errors.push({ field: `claims[${index}].fromInstanceId`, code: 'evidence.identity-mismatch' })
        return
      }
    } else if (actorId && claimedInstance && claimedInstance !== actorId && !operator) {
      errors.push({ field: `claims[${index}].fromInstanceId`, code: 'evidence.identity-mismatch' })
      return
    }
    if (!actorId && !claimedInstance) {
      errors.push({ field: `claims[${index}].fromInstanceId`, code: 'evidence.identity-required' })
      return
    }
    const verifierRole = textOf(item.verifierRole ?? item.verifier ?? ctx.defaultVerifier)
    if (!verifierRole || verifierRole === 'unassigned') {
      errors.push({ field: `claims[${index}].verifierRole`, code: 'evidence.verifier-required' })
      return
    }
    const rawTarget = textOf(item.target)
    if ((strict || boundKind(kind)) && !rawTarget) {
      errors.push({ field: `claims[${index}].target`, code: 'evidence.target-required' })
      return
    }
    const target = rawTarget || goalId
    if (!target) {
      errors.push({ field: `claims[${index}].target`, code: 'evidence.target-required' })
      return
    }
    if (goalId && target !== goalId) {
      errors.push({ field: `claims[${index}].target`, code: 'evidence.binding-mismatch' })
      return
    }
    const bindingGoal = goalId || target
    if (planId && textOf(item.planId) && textOf(item.planId) !== planId) {
      errors.push({ field: `claims[${index}].planId`, code: 'evidence.binding-mismatch' })
      return
    }
    if (item.planRevision !== undefined && ctx.planRevision !== undefined
      && Number(item.planRevision) !== planRevision) {
      errors.push({ field: `claims[${index}].planRevision`, code: 'evidence.binding-mismatch' })
      return
    }
    let id = textOf(item.id) || `CL-${index + 1}`
    if (usedIds.has(id)) id = `${id}-${index + 1}`
    usedIds.add(id)
    const submittedBy = {
      kind: textOf(actor?.kind) || 'member',
      id: actorId || claimedInstance || 'unknown',
      ...(textOf(actor?.source) ? { source: textOf(actor.source) } : {}),
      ...(claimedInstance && claimedInstance !== (actorId || claimedInstance) ? { instanceId: claimedInstance, onBehalfOf: claimedInstance } : { instanceId: claimedInstance || actorId || 'unknown' }),
    }
    const rawEvidence = listOf(item.evidence)
    if (boundKind(kind) && !rawEvidence.length) {
      errors.push({ field: `claims[${index}].evidence`, code: 'evidence.claim-evidence-required' })
      return
    }
    const evidence = []
    for (const [evIndex, rawItem] of rawEvidence.entries()) {
      const entryObj = isObject(rawItem) ? rawItem : { ref: rawItem }
      const ref = textOf(entryObj.ref ?? entryObj.evidenceRef ?? entryObj)
      const fieldBase = `claims[${index}].evidence[${evIndex}]`
      if (!ref) { errors.push({ field: `${fieldBase}.ref`, code: 'evidence.ref-required' }); continue }
      if (entryObj.goalId && textOf(entryObj.goalId) !== bindingGoal) {
        errors.push({ field: `${fieldBase}.goalId`, code: 'evidence.binding-mismatch' }); continue
      }
      if (entryObj.planId && planId && textOf(entryObj.planId) !== planId) {
        errors.push({ field: `${fieldBase}.planId`, code: 'evidence.binding-mismatch' }); continue
      }
      if (entryObj.planRevision !== undefined && ctx.planRevision !== undefined && Number(entryObj.planRevision) !== planRevision) {
        errors.push({ field: `${fieldBase}.planRevision`, code: 'evidence.binding-mismatch' }); continue
      }
      const rawBindingTarget = textOf(entryObj.target)
      if (rawBindingTarget && hasCtxTarget && ctxTarget && rawBindingTarget !== ctxTarget) {
        errors.push({ field: `${fieldBase}.target`, code: 'evidence.binding-mismatch' }); continue
      }
      const declaredSha = textOf(entryObj.sha256).toLowerCase()
      const declaredBytes = Number(entryObj.bytes)
      const declaredAt = textOf(entryObj.recordedAt)
      const declaredGoal = textOf(entryObj.goalId)
      if (boundKind(kind)) {
        if (!/^[0-9a-f]{64}$/.test(declaredSha)) { errors.push({ field: `${fieldBase}.sha256`, code: 'evidence.digest-required' }); continue }
        if (!Number.isFinite(declaredBytes) || declaredBytes <= 0) { errors.push({ field: `${fieldBase}.bytes`, code: 'evidence.bytes-required' }); continue }
        if (!declaredAt) { errors.push({ field: `${fieldBase}.recordedAt`, code: 'evidence.recorded-at-required' }); continue }
        if (!declaredGoal) { errors.push({ field: `${fieldBase}.goalId`, code: 'evidence.goal-required' }); continue }
        if (declaredGoal !== bindingGoal) { errors.push({ field: `${fieldBase}.goalId`, code: 'evidence.binding-mismatch' }); continue }
      }
      let sha256 = ''
      let bytes = 0
      const messageRef = messageRefOf(ref)
      const path = !messageRef && stateDir ? artifactPathOf(stateDir, ref) : null
      if (messageRef) {
        if (!stateDir) { errors.push({ field: `${fieldBase}.ref`, code: 'evidence.artifact-missing' }); continue }
        const resolved = inspectMessageBinding(stateDir, messageRef.collaborationId, messageRef.messageId, declaredSha, declaredBytes)
        if (!resolved.ok) {
          const code = resolved.reasonCode === 'evidence.unbound' ? 'evidence.artifact-missing' : resolved.reasonCode
          errors.push({ field: `${fieldBase}.${resolved.reasonCode === 'evidence.size-mismatch' || resolved.reasonCode === 'evidence.digest-mismatch' ? 'sha256' : 'ref'}`,
            code: boundKind(kind) ? code : 'evidence.artifact-missing' })
          continue
        }
        sha256 = resolved.actual.sha256
        bytes = resolved.actual.bytes
      } else if (!path) {
        if (boundKind(kind)) { errors.push({ field: `${fieldBase}.ref`, code: 'evidence.artifact-missing' }); continue }
      } else {
        try {
          const actual = fingerprintOf(path)
          if (actual) { sha256 = actual.sha256; bytes = actual.bytes }
        } catch { /* handled below */ }
        if (!sha256 || !bytes) {
          if (boundKind(kind)) { errors.push({ field: `${fieldBase}.ref`, code: 'evidence.artifact-missing' }); continue }
        } else {
          if (declaredSha && declaredSha !== sha256) {
            errors.push({ field: `${fieldBase}.sha256`, code: 'evidence.digest-mismatch' }); continue
          }
          if (Number.isFinite(declaredBytes) && declaredBytes > 0 && declaredBytes !== bytes) {
            errors.push({ field: `${fieldBase}.bytes`, code: 'evidence.digest-mismatch' }); continue
          }
        }
      }
      const evidenceTarget = (hasCtxTarget && ctxTarget) || rawBindingTarget || target
      evidence.push({
        ref, ...(sha256 ? { sha256 } : {}), ...(bytes ? { bytes } : {}), recordedAt: declaredAt || at,
        goalId: bindingGoal, ...(planId ? { planId } : {}), planRevision,
        submittedBy, verifierRole, target: evidenceTarget,
        ...(textOf(entryObj.verifierRole) ? { verifierRole: textOf(entryObj.verifierRole) } : {}),
      })
    }
    const relatedIds = listOf(item.relatedIds).map(textOf).filter(Boolean)
    const sources = listOf(item.sources).map(source => isObject(source)
      ? { kind: textOf(source.kind) || 'member', instanceId: textOf(source.instanceId ?? source.id),
        ...(textOf(source.role) ? { role: textOf(source.role) } : {}), ...(textOf(source.at) ? { at: textOf(source.at) } : {}) }
      : { kind: 'member', instanceId: textOf(source) }).filter(source => source.instanceId || source.kind)
    if (strict && !sources.length) {
      errors.push({ field: `claims[${index}].sources`, code: 'evidence.sources-required' })
      return
    }
    if (!sources.length) {
      sources.push({ kind: kind === 'counter-evidence' ? 'counter' : 'member',
        instanceId: claimedInstance || actorId || 'unknown', ...(actor?.role ? { role: String(actor.role) } : {}), at })
    }
    claims.push({
      id, kind, text, sources, evidence, relatedIds, target, verifierRole, submittedBy, recordedAt: at,
      ...(planId ? { planId } : {}), planRevision,
    })
  })
  const ids = new Set(claims.map(claim => claim.id))
  for (const claim of claims) {
    const dangling = claim.relatedIds.filter(id => !ids.has(id))
    if (dangling.length) errors.push({ field: `claims.${claim.id}.relatedIds`, code: 'evidence.claim-related-unknown' })
  }
  const evidenceBindings = claims.flatMap(claim => claim.evidence.map(binding => ({ claimId: claim.id, ...binding })))
  return { ok: errors.length === 0, claims: errors.length ? [] : claims, evidenceBindings, errors }
}

const MESSAGE_REF = /^message:([^:]+):([^:]+)$/
const messageRefOf = ref => {
  const match = MESSAGE_REF.exec(textOf(ref))
  return match ? { collaborationId: match[1], messageId: match[2] } : null
}

/** Read the stored original of a message reference. Missing message metadata or legacy unverified bodies never pass. */
function inspectMessageBinding(stateDir, collaborationId, messageId, declaredSha, declaredBytes) {
  const expected = { sha256: declaredSha, bytes: declaredBytes }
  let stored
  try {
    const raw = JSON.parse(readFileSync(join(stateDir, 'coordination.json'), 'utf8'))
    stored = listOf(raw?.messages).find(item => item?.id === messageId && item?.collaborationId === collaborationId)
  } catch { return { ok: false, state: 'missing', reasonCode: 'evidence.missing', expected, actual: null } }
  if (!stored || typeof stored.body !== 'string') return { ok: false, state: 'missing', reasonCode: 'evidence.missing', expected, actual: null }
  const meta = stored.bodyMeta
  if (!isObject(meta) || meta.version !== 1 || meta.complete !== true) {
    return { ok: false, state: 'stale', reasonCode: 'evidence.truncated', expected, actual: null }
  }
  const actual = { bytes: Buffer.byteLength(stored.body, 'utf8'), sha256: createHash('sha256').update(stored.body).digest('hex') }
  if (Number(meta.chars) !== stored.body.length || Number(meta.bytes) !== actual.bytes || textOf(meta.sha256).toLowerCase() !== actual.sha256) {
    return { ok: false, state: 'stale', reasonCode: 'evidence.digest-mismatch', expected: { sha256: textOf(meta.sha256).toLowerCase(), bytes: Number(meta.bytes) }, actual }
  }
  if (actual.bytes !== declaredBytes) return { ok: false, state: 'stale', reasonCode: 'evidence.size-mismatch', expected, actual }
  if (actual.sha256 !== declaredSha) return { ok: false, state: 'stale', reasonCode: 'evidence.digest-mismatch', expected, actual }
  return { ok: true, state: 'valid', reasonCode: '', expected, actual }
}

/**
 * Inspect one stored evidence binding against the original on disk (or the stored message original).
 * Returns a stable reason code for missing / unreadable / size / digest / truncated / unbound failures.
 * @param {string} stateDir @param {any} binding
 */
export function inspectBinding(stateDir, binding) {
  const ref = textOf(binding?.ref)
  const sha = textOf(binding?.sha256).toLowerCase()
  const bytes = Number(binding?.bytes)
  const expected = { sha256: sha, bytes }
  const unbound = () => ({ ok: false, state: 'unbound', reasonCode: 'evidence.unbound', expected, actual: null })
  if (!ref) return unbound()
  if (!/^[0-9a-f]{64}$/.test(sha) || !Number.isFinite(bytes) || bytes <= 0 || !textOf(binding?.recordedAt)
    || !textOf(binding?.goalId) || !textOf(binding?.verifierRole) || !textOf(binding?.submittedBy?.id)
    || !textOf(binding?.target)) return unbound()
  const messageRef = messageRefOf(ref)
  if (messageRef) {
    if (!stateDir) return unbound()
    return inspectMessageBinding(stateDir, messageRef.collaborationId, messageRef.messageId, sha, bytes)
  }
  const path = stateDir ? artifactPathOf(stateDir, ref) : null
  if (!path) return unbound()
  let info
  try { info = statSync(path) }
  catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return { ok: false, state: 'missing', reasonCode: 'evidence.missing', expected, actual: null }
    return { ok: false, state: 'missing', reasonCode: 'evidence.unreadable', expected, actual: null }
  }
  if (!info.isFile()) return { ok: false, state: 'missing', reasonCode: 'evidence.unreadable', expected, actual: null }
  let content
  try { content = readFileSync(path) }
  catch { return { ok: false, state: 'missing', reasonCode: 'evidence.unreadable', expected, actual: null } }
  if (info.size <= 0 || content.length <= 0) return { ok: false, state: 'missing', reasonCode: 'evidence.unreadable', expected, actual: null }
  const actual = { bytes: content.length, sha256: createHash('sha256').update(content).digest('hex') }
  if (actual.bytes !== bytes) return { ok: false, state: 'stale', reasonCode: 'evidence.size-mismatch', expected, actual }
  if (actual.sha256 !== sha) return { ok: false, state: 'stale', reasonCode: 'evidence.digest-mismatch', expected, actual }
  return { ok: true, state: 'valid', reasonCode: '', expected, actual }
}

/** Evaluate one binding against the current artifact on disk. Never rewrites the stored binding. */
export function evaluateBinding(stateDir, binding) {
  return inspectBinding(stateDir, binding).state
}

/** Attach derived binding states to claims without mutating stored history. */
export function deriveClaims(claims, stateDir) {
  return listOf(claims).map(claim => {
    const evidence = listOf(claim?.evidence).map(binding => {
      const inspected = inspectBinding(stateDir, binding)
      return { ...binding, state: inspected.state, ...(inspected.reasonCode ? { reasonCode: inspected.reasonCode } : {}) }
    })
    const states = evidence.map(binding => binding.state)
    const bindingStatus = !states.length ? 'unbound'
      : states.includes('missing') ? 'missing'
        : states.includes('stale') ? 'stale'
          : states.includes('unbound') ? 'unbound' : 'valid'
    return { ...claim, evidence, bindingStatus }
  })
}

function suggestionOf({ hypothesis, experiment, expected, owner, relatedIds = [], acIds = [] }) {
  return { hypothesis, experiment, expected, owner: owner || 'unassigned', relatedIds, acIds }
}

/**
 * Evaluate consensus against the independent verification ledger. Pure/sync once the ledger snapshot and disk
 * artifacts are available. Returns status ready|pending|suggestion plus blockers, per-AC results and experiment
 * suggestions that distinguish each hypothesis.
 */
export function evaluateConsensus({ claims = [], stateDir = '', ledger = null, goalId = '', planId = '', planRevision = 0, target = '' } = {}) {
  const expectedGoal = textOf(goalId)
  const expectedPlan = textOf(planId)
  const expectedRevision = Number(planRevision || 0)
  const expectedTarget = textOf(target)
  const derived = deriveClaims(claims, stateDir)
  const blockers = []
  if (!derived.length) blockers.push({ code: 'consensus.no-claims' })
  for (const claim of derived) {
    if (expectedGoal && textOf(claim.target) !== expectedGoal) {
      blockers.push({ code: 'consensus.claim-target-mismatch', claimId: claim.id })
    }
    if (expectedPlan && textOf(claim.planId) && (textOf(claim.planId) !== expectedPlan
      || (expectedRevision && Number(claim.planRevision) !== expectedRevision))) {
      blockers.push({ code: 'consensus.claim-plan-mismatch', claimId: claim.id })
    }
    if (claim.kind === 'hypothesis' || claim.kind === 'unknown') {
      blockers.push({ code: claim.kind === 'hypothesis' ? 'consensus.hypothesis-unresolved' : 'consensus.claim-unknown', claimId: claim.id })
    }
    if (claim.kind === 'verified' && !claim.evidence.length) {
      blockers.push({ code: 'consensus.verified-without-evidence', claimId: claim.id })
    }
    for (const binding of claim.evidence) {
      if (expectedGoal && textOf(binding.goalId) !== expectedGoal) {
        blockers.push({ code: 'consensus.binding-goal-mismatch', claimId: claim.id })
      }
      if (expectedPlan && (textOf(binding.planId) !== expectedPlan
        || (expectedRevision && Number(binding.planRevision) !== expectedRevision))) {
        blockers.push({ code: 'consensus.claim-plan-mismatch', claimId: claim.id })
      }
      if (expectedTarget && textOf(binding.target) !== expectedTarget) {
        blockers.push({ code: 'consensus.claim-target-mismatch', claimId: claim.id })
      }
      if (binding.state === 'valid') continue
      const code = binding.state === 'missing' ? 'evidence.missing'
        : binding.state === 'stale' ? 'evidence.stale' : 'evidence.unbound'
      blockers.push({ code, claimId: claim.id, ref: String(binding.ref ?? ''), state: binding.state,
        ...(binding.reasonCode ? { reasonCode: binding.reasonCode } : {}) })
    }
    if (claim.kind === 'verified' && claim.evidence.length && claim.evidence.some(binding => binding.state !== 'valid')) {
      blockers.push({ code: 'consensus.verified-evidence-invalid', claimId: claim.id })
    }
  }
  const acs = listOf(ledger?.acs ?? ledger?.results).map(item => ({
    acId: String(item?.acId ?? ''), state: String(item?.state ?? 'unverified'),
    validity: String(item?.validity ?? 'unbound'), reason: String(item?.reason ?? ''),
    evidenceRefs: listOf(item?.evidenceRefs),
  }))
  const ledgerOutcome = String(ledger?.outcome ?? 'unverified')
  if (ledger?.reason && !acs.length) blockers.push({ code: 'consensus.ledger-unavailable', detail: String(ledger.reason) })
  if (!acs.length) blockers.push({ code: 'consensus.no-verification-ledger' })
  else if (ledgerOutcome !== 'passed') blockers.push({ code: 'consensus.ledger-not-passed', outcome: ledgerOutcome })
  for (const ac of acs) {
    if (ac.state !== 'passed' || ac.validity !== 'current') {
      blockers.push({ code: 'consensus.ac-not-verified', acId: ac.acId, state: ac.state, validity: ac.validity })
    }
  }
  if (expectedGoal && textOf(ledger?.goalId) !== expectedGoal) {
    blockers.push({ code: 'consensus.ledger-goal-mismatch' })
  }
  if (expectedPlan && textOf(ledger?.planId) !== expectedPlan) {
    blockers.push({ code: 'consensus.ledger-plan-mismatch' })
  }
  if (expectedPlan && (ledger?.planRevision === undefined || ledger?.planRevision === null
    || Number(ledger.planRevision) !== expectedRevision)) {
    blockers.push({ code: 'consensus.ledger-plan-revision-mismatch' })
  }
  if (expectedTarget && textOf(ledger?.target) !== expectedTarget) {
    blockers.push({ code: 'consensus.ledger-target-mismatch' })
  }
  const ready = blockers.length === 0
  const suggestions = []
  const pushSuggestion = suggestion => {
    const key = JSON.stringify([suggestion.hypothesis, suggestion.experiment, suggestion.acIds])
    if (!suggestions.some(existing => JSON.stringify([existing.hypothesis, existing.experiment, existing.acIds]) === key)) suggestions.push(suggestion)
  }
  for (const claim of derived) {
    if (claim.kind === 'hypothesis') {
      const linked = derived.filter(other => other.kind === 'counter-evidence'
        && (other.relatedIds.includes(claim.id) || claim.relatedIds.includes(other.id)))
      pushSuggestion(suggestionOf({
        hypothesis: claim.text,
        experiment: linked.length
          ? `针对假设设计对照实验，同时复核反证：${linked.map(item => item.text).join('；')}`
          : '设计可重复的对照实验（处理组/对照组或等价观测），记录可量化指标',
        expected: linked.length ? '处理组与对照组结果应可区分假设成立与否，且反证现象不再出现或可被解释' : '若假设不成立，观测结果应与假设预测明显不同',
        owner: claim.verifierRole, relatedIds: [...new Set([claim.id, ...linked.map(item => item.id)])],
      }))
    } else if (claim.kind === 'counter-evidence') {
      pushSuggestion(suggestionOf({
        hypothesis: `反证：${claim.text}`,
        experiment: '复现反证现象并设置对照组，确认其触发条件与边界',
        expected: '反证在对照条件下可复现，或定位到其不成立的明确条件',
        owner: claim.verifierRole, relatedIds: claim.relatedIds,
      }))
    } else if (claim.kind === 'verified' && claim.bindingStatus !== 'valid') {
      pushSuggestion(suggestionOf({
        hypothesis: claim.text,
        experiment: '重新执行验证实验并把原件摘要绑定到当前版本',
        expected: '证据绑定状态为有效（valid）且台账逐项通过',
        owner: claim.verifierRole, relatedIds: [claim.id],
      }))
    }
  }
  for (const ac of acs) {
    if (ac.state === 'passed' && ac.validity === 'current') continue
    pushSuggestion(suggestionOf({
      hypothesis: `AC ${ac.acId} 的验收主张尚未被实验支持（${ac.state}/${ac.validity}）`,
      experiment: `补充针对 ${ac.acId} 的可复现实验/测试，并作为独立验证记录写入验证台账`,
      expected: '验证台账对当前契约修订与目标逐项判定 passed，且证据有效',
      owner: '独立验证责任方', acIds: [ac.acId],
    }))
  }
  if (!derived.length) {
    pushSuggestion(suggestionOf({
      hypothesis: '当前结论包没有结构化主张',
      experiment: '补录假设、观察与反证条目，并为每条结论绑定可核对的原件摘要',
      expected: '假设与反证同时保留来源，所有已证实条目有有效证据绑定',
      owner: '结论提交方',
    }))
  }
  const hasHard = blockers.some(blocker => blocker.code.startsWith('evidence.')
    || blocker.code.includes('mismatch')
    || blocker.code === 'consensus.verified-evidence-invalid'
    || (blocker.code === 'consensus.ledger-not-passed' && blocker.outcome === 'conflict'))
  const status = ready ? 'ready' : (hasHard || !suggestions.length ? 'pending' : 'suggestion')
  return {
    status, ready,
    blockers, suggestions: ready ? [] : suggestions,
    claims: derived,
    acs,
    ledger: { outcome: ledgerOutcome, ...(ledger?.reason ? { reason: String(ledger.reason) } : {}),
      ...(textOf(ledger?.goalId) ? { goalId: textOf(ledger.goalId) } : {}),
      ...(textOf(ledger?.planId) ? { planId: textOf(ledger.planId) } : {}),
      ...(ledger?.planRevision !== undefined ? { planRevision: Number(ledger.planRevision) } : {}),
      ...(textOf(ledger?.target) ? { target: textOf(ledger.target) } : {}) },
    ...(expectedGoal ? { goalId: expectedGoal } : {}),
    ...(expectedPlan ? { planId: expectedPlan } : {}),
    ...(expectedRevision ? { planRevision: expectedRevision } : {}),
    ...(expectedTarget ? { target: expectedTarget } : {}),
  }
}

/**
 * Validate claims embedded in a workflow node report JSON (preserves sources and kinds).
 * Identity, goal and plan are taken from the authenticated caller/workflow context, never from the report body.
 */
export function validateReportClaims(parsed, options = {}) {
  if (!isObject(parsed) || parsed.claims === undefined) return []
  if (!Array.isArray(parsed.claims)) return ['claims']
  if (!parsed.claims.length) return ['claims']
  const { stateDir = '' } = options
  const trust = isObject(options.trust) ? options.trust : {}
  const actorValue = options.actor ?? trust.actor
  const actorId = textOf(options.actorId ?? trust.actorId ?? (isObject(actorValue) ? actorValue.id : actorValue))
  const goalId = textOf(options.goalId ?? trust.goalId)
  if (!actorId) return ['claims(identity)']
  if (!goalId) return ['claims(target)']
  const declaredGoal = textOf(parsed.goalId)
  if (declaredGoal && declaredGoal !== goalId) return ['claims(target)']
  const planId = textOf(options.planId ?? trust.planId ?? options.plan?.id)
  const planRevision = options.planRevision ?? trust.planRevision ?? options.plan?.revision
  const rawTarget = options.target ?? trust.target
  const target = rawTarget === undefined || rawTarget === null ? undefined : textOf(rawTarget)
  const pack = normalizeClaims(parsed.claims, {
    now: new Date().toISOString(), stateDir, strict: true, requireActor: true,
    actor: isObject(actorValue) ? actorValue : { kind: 'workflow-node', id: actorId },
    goalId, ...(planId ? { planId } : {}),
    ...(planRevision !== undefined && planRevision !== null ? { planRevision: Number(planRevision) } : {}),
    ...(target !== undefined ? { target } : {}),
  })
  if (!pack.ok) {
    const issues = []
    for (const error of pack.errors) {
      const code = error.code.replace(/^evidence\./, '')
      const label = code.includes('identity') ? 'identity'
        : code.includes('binding-mismatch') ? 'binding'
        : code.includes('target') || code.includes('goal') ? 'target'
          : code.includes('verifier') ? 'verifier'
            : code.includes('sources') ? 'sources'
              : code.includes('digest') || code.includes('bytes') || code.includes('recorded') ? 'binding'
                : code.includes('artifact') ? 'evidence-missing'
                  : code.includes('claim-evidence') ? 'evidence'
                    : error.code
      const key = `claims(${label})`
      if (!issues.includes(key)) issues.push(key)
    }
    return issues.length ? issues : ['claims(invalid)']
  }
  return []
}
