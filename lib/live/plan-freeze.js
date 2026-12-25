import { createHash } from 'node:crypto'
import { canonicalJson } from './workflow-store.js'

const nonempty = value => typeof value === 'string' && !!value.trim() && value.length <= 1000

/** Validate an Agent proposal against the Host-owned target, AC set and allowed actions. */
export function freezePlan(proposal, { target, acs = [], revision, allowedActions = ['read-only-verification'], observationDigest = undefined, allowedCapabilities = null }) {
  const ids = new Set(acs.map(ac => ac.id))
  if (!proposal || typeof proposal !== 'object' || Array.isArray(proposal)
    || proposal.target !== target || !target || !Number.isSafeInteger(revision)
    || !ids.size || !Array.isArray(proposal.checks) || !proposal.checks.length || proposal.checks.length > 100)
    throw Error('计划与冻结候选或 AC 契约不匹配')
  const covered = new Set()
  const checks = proposal.checks.map((check, index) => {
    if (!check || !ids.has(check.acId) || !nonempty(check.condition) || !nonempty(check.method)
      || !Array.isArray(check.evidence) || !check.evidence.length || check.evidence.some(value => !nonempty(value))
      || !Array.isArray(check.sources) || !check.sources.length || check.sources.some(value => !nonempty(value))
      || (allowedCapabilities && (!Array.isArray(check.capabilities) || !check.capabilities.length
        || check.capabilities.some(value => !allowedCapabilities.includes(value)))))
      throw Error('计划检查项缺少归属、可验证条件、方法或证据来源，或要求了未授权能力')
    covered.add(check.acId)
    // The Host assigns stable identities after validating the proposal. A report cannot invent
    // a new condition or reuse a passed result for two planned conditions.
    return { ...structuredClone(check), id: `check-${index + 1}` }
  })
  if ([...ids].some(id => !covered.has(id))) throw Error('计划未覆盖全部 AC')
  const actions = proposal.actions ?? []
  if (!Array.isArray(actions) || actions.length > 50) throw Error('计划动作无效')
  const actionIds = new Set()
  for (const action of actions) {
    if (!action || !nonempty(action.id) || actionIds.has(action.id)
      || !nonempty(action.purpose) || !nonempty(action.resource) || !nonempty(action.effect)
      || !nonempty(action.recovery) || !allowedActions.includes(action.effect))
      throw Error('计划动作超出授权或缺少恢复条件')
    actionIds.add(action.id)
  }
  const frozen = { target, revision, ...(observationDigest ? { observationDigest } : {}), checks, actions: structuredClone(actions) }
  return { ...frozen, digest: createHash('sha256').update(canonicalJson(frozen)).digest('hex') }
}

/** Match every reported observation to exactly one frozen condition before importing AC results. */
/** @param {any} plan @param {any} report @param {{target?: string, revision?: number, acIds?: string[]}} [binding] */
export function validatePlanResults(plan, report, { target, revision, acIds } = {}) {
  const { digest: planDigest, ...planBody } = plan ?? {}
  if (!plan || plan.target !== target || plan.revision !== revision || report?.planDigest !== plan.digest
    || planDigest !== createHash('sha256').update(canonicalJson(planBody)).digest('hex')
    || !Array.isArray(plan.checks) || !plan.checks.length) throw Error('验收报告与冻结计划或候选不匹配')
  const expectedAcs = new Set(acIds ?? [])
  const rows = report.acs ?? report.results
  if (!Array.isArray(rows) || rows.length !== expectedAcs.size
    || new Set(rows.map(row => row?.acId ?? row?.id)).size !== rows.length
    || rows.some(row => !expectedAcs.has(row?.acId ?? row?.id))) throw Error('验收报告 AC 范围与冻结契约不匹配')
  for (const row of rows) {
    const acId = row.acId ?? row.id
    const expected = plan.checks.filter(check => check.acId === acId)
    const actual = row.checks
    if (!Array.isArray(actual) || actual.length !== expected.length
      || new Set(actual.map(check => check?.checkId)).size !== actual.length
      || expected.some(check => !actual.some(item => item?.checkId === check.id)))
      throw Error(`验收报告缺少冻结条件：${acId}`)
    for (const check of actual) {
      if (!['passed', 'failed', 'blocked', 'not-run'].includes(check.result)
        || typeof check.observed !== 'string' || !check.observed.trim()
        || (check.result === 'passed' && (!Array.isArray(check.evidenceRefs)
          || !check.evidenceRefs.some(ref => typeof ref === 'string' && ref.trim())
          || !check.evidenceRefs.every(ref => row.evidenceRefs?.includes(ref)))))
        throw Error(`验收条件缺少观察或证据：${acId}/${check.checkId}`)
    }
    if (row.result === 'passed' && actual.some(check => check.result !== 'passed'))
      throw Error(`AC 通过与冻结条件结果冲突：${acId}`)
  }
  return rows
}

/** An independent report must re-evaluate every frozen condition and identify the exact first report it reviewed. */
export function validateIndependentReview(plan, report, binding = {}) {
  if (!['pass', 'fail', 'blocked'].includes(report?.verdict)
    || report.target !== binding.target || report.verificationDigest !== binding.verificationDigest)
    throw Error('独立复核未绑定候选或原报告')
  const rows = validatePlanResults(plan, report, binding)
  if (report.verdict === 'pass' && rows.some(row => row.result !== 'passed'
    || row.checks.some(check => check.result !== 'passed')))
    throw Error('独立复核通过结论与逐条件结果冲突')
  return rows
}
