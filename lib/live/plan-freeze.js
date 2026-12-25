import { createHash } from 'node:crypto'
import { canonicalJson } from './workflow-store.js'

const nonempty = value => typeof value === 'string' && !!value.trim() && value.length <= 1000

/** Validate an Agent proposal against the Host-owned target, AC set and allowed actions. */
export function freezePlan(proposal, { target, acs = [], revision, allowedActions = ['read-only-verification'] }) {
  const ids = new Set(acs.map(ac => ac.id))
  if (!proposal || typeof proposal !== 'object' || Array.isArray(proposal)
    || proposal.target !== target || !target || !Number.isSafeInteger(revision)
    || !ids.size || !Array.isArray(proposal.checks) || !proposal.checks.length || proposal.checks.length > 100)
    throw Error('计划与冻结候选或 AC 契约不匹配')
  const covered = new Set()
  const checks = proposal.checks.map(check => {
    if (!check || !ids.has(check.acId) || !nonempty(check.condition) || !nonempty(check.method)
      || !Array.isArray(check.evidence) || !check.evidence.length || check.evidence.some(value => !nonempty(value))
      || !Array.isArray(check.sources) || !check.sources.length || check.sources.some(value => !nonempty(value)))
      throw Error('计划检查项缺少归属、可验证条件、方法或证据来源')
    covered.add(check.acId)
    return structuredClone(check)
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
  const frozen = { target, revision, checks, actions: structuredClone(actions) }
  return { ...frozen, digest: createHash('sha256').update(canonicalJson(frozen)).digest('hex') }
}
