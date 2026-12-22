/**
 * Test-only compatibility helper for legacy decision tests written before unified request identity.
 * It fills a deterministic request key and the current target snapshot when a legacy test omitted them,
 * while preserving every explicit value (so stale/conflict/replay tests still hit the unified guard).
 * Production entry points never import this module: they must send complete identity or fail closed.
 */
import { GoalStore } from './goals.js'
import { findingSnapshotOf } from './findings.js'
import { Engine } from './engine.js'
import { retryEligibilityOf } from './workflow-store.js'

let installed = false
let seq = 0
const RAW = '__legacyRawDecision'

/** @param {any} last */
const isRaw = last => Boolean(last && typeof last === 'object' && last[RAW] === true)

/** @param {any} options */
function stripRaw(options) {
  const copy = { ...options }
  delete copy[RAW]
  return copy
}

/** @param {any} store @param {any} goalRef */
function contractOf(store, goalRef) {
  const goal = typeof goalRef === 'string' ? store.get(goalRef) : goalRef
  if (!goal) return { goal: null, contract: null, state: null }
  if (!goal.workflowRef) return { goal, contract: { revision: 0, target: '' }, state: null }
  let state = null
  try { state = store.workflowStores.get(goal.id)?.ensureLoaded?.() ?? null } catch { state = null }
  return { goal, contract: state?.contract ?? { revision: 1, target: '' }, state }
}

/** @param {any} store @param {string} name @param {string} kind */
function wrapStore(store, name, kind) {
  const original = GoalStore.prototype[name]
  if (typeof original !== 'function') return
  GoalStore.prototype[name] = async function (...args) {
    const lastIndex = args.length - 1
    const last = args[lastIndex]
    if (isRaw(last)) {
      args[lastIndex] = stripRaw(last)
      return original.apply(this, args)
    }
    const options = { ...(last && typeof last === 'object' ? last : {}) }
    const goalRef = kind === 'id' ? args[0] : args[0]
    const { goal, contract, state } = contractOf(this, goalRef)
    if (!Object.prototype.hasOwnProperty.call(options, 'requestId') || options.requestId === undefined || options.requestId === null) options.requestId = `legacy-${name}-${++seq}`
    if (contract) {
      if (!Object.prototype.hasOwnProperty.call(options, 'expectedRevision')
        || options.expectedRevision === null || options.expectedRevision === undefined) {
        options.expectedRevision = Number(contract.revision ?? 0)
      }
      if (!Object.prototype.hasOwnProperty.call(options, 'expectedTarget')
        || options.expectedTarget === undefined) options.expectedTarget = String(contract.target ?? '')
    }
    if (name === 'workflowNodeAction' && options.action === 'retry' && options.expectedRetrySnapshot === undefined && state) {
      const node = state.nodes?.find(entry => entry.id === options.nodeId)
      options.expectedRetrySnapshot = retryEligibilityOf(state, node, this.workflowRoundContext(goal)).snapshot
    }
    if (name === 'resolveWorkflowFinding' && !String(options.expectedFindingDigest ?? '').trim()) {
      const finding = (state?.findings ?? []).find(item => String(item?.id) === String(options.findingId))
      options.expectedFindingDigest = finding ? findingSnapshotOf(finding, state.contract) : 'legacy-missing-finding'
    }
    if (name === 'decideException' && !String(options.expectedFailureDigest ?? '').trim()) {
      options.expectedFailureDigest = 'legacy-missing-failure'
    }
    if (name === 'decideException' && !String(options.acId ?? '').trim()) {
      options.acId = 'legacy-missing-ac'
    }
    if (name === 'acceptWorkflow' && !String(options.expectedAcceptanceDigest ?? '').trim()) {
      let digest = ''
      try { digest = this.workflowView(goal)?.acceptanceDigest ?? '' } catch {}
      options.expectedAcceptanceDigest = digest || 'legacy-missing-acceptance'
    }
    if (name === 'confirmWorkflowTarget' && !String(options.target ?? '').trim() && !options.candidateId) {
      options.candidateId = 'legacy-empty-target'
    }
    if (name === 'reconcileWorkflowRunSlot' && options.expectedSnapshot === undefined && options.snapshot === undefined) {
      options.expectedSnapshot = null
    }
    args[lastIndex] = options
    return original.apply(this, args)
  }
}

function wrapEngine() {
  const original = Engine.prototype._submitPlanDecision
  if (typeof original !== 'function') return
  Engine.prototype._submitPlanDecision = async function (collabId, action, request = {}) {
    const req = { ...(request && typeof request === 'object' ? request : {}) }
    if (!Object.prototype.hasOwnProperty.call(req, 'requestId') || req.requestId === undefined
      || req.requestId === null || String(req.requestId).trim() === '') {
      req.requestId = `legacy-plan-${action}-${++seq}`
    }
    if (req.revision === undefined || req.revision === null) {
      try {
        const view = this.coordination?.collaborationView?.(collabId)
        const plan = (view?.plans ?? []).find(item => String(item.id) === String(req.planId))
        if (plan?.revision !== undefined) req.revision = plan.revision
      } catch {}
    }
    return original.call(this, collabId, action, req)
  }
}

export function installLegacyDecisionDefaults() {
  if (installed) return
  installed = true
  wrapStore(GoalStore, 'confirmAc', 'id')
  wrapStore(GoalStore, 'confirmWorkflowAc', 'goal')
  wrapStore(GoalStore, 'requestAcEvidence', 'id')
  wrapStore(GoalStore, 'workflowNodeAction', 'goal')
  wrapStore(GoalStore, 'resolveWorkflowFinding', 'goal')
  wrapStore(GoalStore, 'confirmWorkflowTarget', 'goal')
  wrapStore(GoalStore, 'bindWorkflowCandidate', 'goal')
  wrapStore(GoalStore, 'importWorkflowValidations', 'goal')
  wrapStore(GoalStore, 'decideException', 'goal')
  wrapStore(GoalStore, 'acceptWorkflow', 'goal')
  wrapStore(GoalStore, 'reconcileWorkflowProgramSlot', 'goal')
  wrapStore(GoalStore, 'reconcileWorkflowRunSlot', 'goal')
  wrapEngine()
}
