/**
 * Parent workflow node handoff for a collaboration bound via `collaboration.parent.nodeId`.
 *
 * A bound node never advances on its own member Ticket alone: it waits until the collaboration has an accepted
 * conclusion for the current plan, the conclusion covers every task's required outputs, and the role-specific report
 * fields needed by the parent node are present. The accepted package is then exposed as a durable handoff record.
 */
import { createHash } from 'node:crypto'
import { parentHandoffMissing, requiredOutputsMissing } from './coordination.js'
import { evaluateConsensus, deriveClaims } from './evidence-claims.js'

const textOf = value => (typeof value === 'string' ? value.trim() : '')
const listOf = value => (Array.isArray(value) ? value.filter(item => typeof item === 'string' && item.trim()).map(item => item.trim()) : [])

/**
 * The newest collaboration bound to this workflow node in the goal, if any.
 * A ledger that exists but cannot be read throws: callers must block progression rather than assume "no binding".
 */
export function boundCollaborationFor(engine, goalId, node) {
  const coord = engine?.coordination
  if (!coord) return null
  if (!goalId || !node?.id) return null
  if (typeof coord.listViews !== 'function') throw new Error('coordination listViews unavailable')
  const views = coord.listViews(goalId)
  if (coord.readProblem) throw new Error(String(coord.readProblem))
  if (!Array.isArray(views)) throw new Error('coordination listViews returned invalid data')
  return views.find(collab => collab?.parent?.nodeId === String(node.id)) ?? null
}

/** The accepted conclusion bound to the collaboration's current adopted plan whose evidence consensus is ready. */
export function acceptedConclusionOf(collab, options = {}) {
  if (!collab || collab.status !== 'closed') return null
  const plans = Array.isArray(collab.plans) ? collab.plans : []
  const current = collab.currentPlan ?? plans.find(plan => plan.id === collab.currentPlanId) ?? null
  if (!current) return null
  const conclusions = Array.isArray(collab.conclusions) ? collab.conclusions : []
  const found = conclusions.slice().reverse().find(item => item.status === 'accepted'
    && item.planId === current.id && item.planRevision === current.revision
    && (!collab.lastConclusionId || item.id === collab.lastConclusionId)) ?? null
  if (!found) return null
  const stored = found.evaluation
  if (!stored || stored.ready !== true || stored.status !== 'ready') return null
  const ledger = { outcome: stored.ledger?.outcome ?? 'unverified', acs: stored.acs ?? [],
    ...(stored.ledger?.reason ? { reason: stored.ledger.reason } : {}),
    ...(stored.ledger?.goalId ? { goalId: stored.ledger.goalId } : stored.goalId ? { goalId: stored.goalId } : {}),
    ...(stored.ledger?.planId ? { planId: stored.ledger.planId } : {}),
    ...(stored.ledger?.planRevision !== undefined ? { planRevision: stored.ledger.planRevision } : {}),
    ...(stored.ledger?.target ? { target: stored.ledger.target } : {}) }
  const target = String(collab.target ?? options?.target ?? '')
  if (stored.planId !== current.id || Number(stored.planRevision) !== Number(current.revision)) return null
  if (textOf(collab.goalId) && stored.goalId && String(stored.goalId) !== String(collab.goalId)) return null
  const fresh = evaluateConsensus({
    claims: Array.isArray(found.claims) ? found.claims : [],
    stateDir: String(options?.stateDir ?? ''),
    ledger, goalId: String(collab.goalId ?? ''), planId: current.id, planRevision: current.revision, target,
  })
  if (!fresh.ready) return null
  return { ...found, claims: deriveClaims(found.claims, String(options?.stateDir ?? '')), evaluation: fresh }
}

/** @param {string} code @param {string} reason @param {Record<string, string>} values */
function handoffWait(code, reason, values) {
  return /** @type {{ ready: false, wait: { reason: string, reasonI18n: any } }} */ (
    { ready: false, wait: { reason, reasonI18n: { code, values } } })
}

function reportFieldsOf(conclusion, taskRole) {
  if (taskRole === 'investigate') {
    return {
      problems: listOf(conclusion.problems),
      options: listOf(conclusion.options),
      evidenceRefs: listOf(conclusion.evidenceRefs),
      scenarioIds: listOf(conclusion.acIds),
      openQuestions: listOf(conclusion.openQuestions),
      counterEvidence: listOf(conclusion.counterEvidence),
      claims: Array.isArray(conclusion.claims) ? conclusion.claims : [],
      evidenceEvaluation: conclusion.evaluation ?? null,
    }
  }
  if (taskRole === 'design-solution') {
    return {
      acIds: listOf(conclusion.acIds),
      risks: listOf(conclusion.risks),
      steps: listOf(conclusion.steps),
      verification: listOf(conclusion.verification),
      evidenceRefs: listOf(conclusion.evidenceRefs),
      openQuestions: listOf(conclusion.openQuestions),
      claims: Array.isArray(conclusion.claims) ? conclusion.claims : [],
      evidenceEvaluation: conclusion.evaluation ?? null,
    }
  }
  return {
    summary: textOf(conclusion.summary),
    confirmed: listOf(conclusion.confirmed),
    counterEvidence: listOf(conclusion.counterEvidence),
    openQuestions: listOf(conclusion.openQuestions),
    evidenceRefs: listOf(conclusion.evidenceRefs),
    deliverables: Array.isArray(conclusion.deliverables) ? conclusion.deliverables : [],
    cancellations: Array.isArray(conclusion.cancellations) ? conclusion.cancellations : [],
    claims: Array.isArray(conclusion.claims) ? conclusion.claims : [],
    evidenceEvaluation: conclusion.evaluation ?? null,
  }
}

/**
 * @param {{ engine: any, goalId: string, node: any, baseOutcome?: any }} input
 * @returns {any}
 */
export function collaborationHandoffForNode({ engine, goalId, node, baseOutcome }) {
  let collab
  try {
    collab = boundCollaborationFor(engine, goalId, node)
  } catch (error) {
    const detail = String(error?.message ?? error ?? 'unknown').slice(0, 200)
    return handoffWait('workflow.collab-handoff-unreadable',
      `协同台账读取失败：无法确认父节点 ${node?.id ?? '?'} 的交接状态，已阻止推进（${detail}）`,
      { detail })
  }
  if (!collab) return null
  const conclusion = acceptedConclusionOf(collab, { stateDir: engine?.stateDir ?? '' })
  if (!conclusion) {
    const hasAccepted = collab.status === 'closed' && (collab.conclusions ?? []).some(item => item.status === 'accepted')
    return handoffWait(hasAccepted ? 'workflow.collab-handoff-evidence-pending' : 'workflow.collab-handoff-pending',
      hasAccepted
        ? `协同 ${collab.id} 的已接受结论缺少有效实验证据/台账校验：父节点 ${node.id} 不能交接`
        : `协同 ${collab.id} 尚未收口：等待结论包验收后父节点 ${node.id} 才能继续`,
      { collaboration: collab.id, node: String(node.id) })
  }
  const plan = collab.currentPlan ?? (collab.plans ?? []).find(item => item.id === collab.currentPlanId) ?? null
  if (!plan) {
    return handoffWait('workflow.collab-handoff-missing', `协同 ${collab.id} 缺少当前计划：不能交接给父节点 ${node.id}`,
      { fields: 'plan' })
  }
  const deliverables = Array.isArray(conclusion.deliverables) ? conclusion.deliverables : []
  const missingOutputs = requiredOutputsMissing(plan, deliverables)
  if (missingOutputs.length) {
    return handoffWait('workflow.collab-handoff-missing',
      `协同结论包缺少父节点必需产物：${missingOutputs.map(item => `${item.task}:${item.output}`).join('、')}`,
      { fields: missingOutputs.map(item => `${item.task}:${item.output}`).join(', ') })
  }
  // The workflow ledger's node role is authoritative. A request-supplied parent.taskRole can never relax validation,
  // and a mismatch blocks instead of silently falling back to either value.
  const authoritativeRole = textOf(node.taskRole)
  const declaredRole = textOf(collab.parent?.taskRole)
  if (!authoritativeRole) {
    return handoffWait('workflow.collab-handoff-missing',
      `工作流节点 ${node.id} 缺少权威角色配置：不能交接给父节点`,
      { fields: 'node.taskRole' })
  }
  if (declaredRole && declaredRole !== authoritativeRole) {
    return handoffWait('workflow.collab-handoff-role-mismatch',
      `协同绑定的父节点角色 ${declaredRole} 与工作流权威角色 ${authoritativeRole} 不一致：拒绝交接`,
      { declared: declaredRole, authoritative: authoritativeRole })
  }
  const parent = { nodeId: String(node.id), taskRole: authoritativeRole }
  const missingFields = parentHandoffMissing(parent, conclusion)
  if (missingFields.length) {
    return handoffWait('workflow.collab-handoff-missing',
      `协同结论包缺少父节点交接字段：${missingFields.join('、')}`,
      { fields: missingFields.join(', ') })
  }
  const reportFields = reportFieldsOf(conclusion, parent.taskRole)
  const reportText = [
    `# 协同结论交接：${collab.id} / ${conclusion.id}（计划 ${plan.id} r${plan.revision}）`,
    textOf(conclusion.summary),
    '```json',
    JSON.stringify(reportFields, null, 2),
    '```',
  ].filter(Boolean).join('\n\n')
  const info = {
    collaborationId: collab.id,
    parentNodeId: String(node.id),
    parentTaskRole: parent.taskRole || null,
    planId: plan.id,
    planRevision: conclusion.planRevision ?? plan.revision,
    conclusionId: conclusion.id,
    acceptedAt: conclusion.decidedAt ?? conclusion.submittedAt ?? null,
    summary: textOf(conclusion.summary),
    deliverables: deliverables.map(item => ({ ...(item.taskId ? { taskId: item.taskId } : {}), output: item.output, evidenceRef: item.evidenceRef })),
    cancellations: Array.isArray(conclusion.cancellations) ? conclusion.cancellations : [],
    confirmed: listOf(conclusion.confirmed),
    counterEvidence: listOf(conclusion.counterEvidence),
    openQuestions: listOf(conclusion.openQuestions),
    designChoices: listOf(conclusion.designChoices),
    impact: listOf(conclusion.impact),
    verification: listOf(conclusion.verification),
    nextSteps: listOf(conclusion.nextSteps),
    evidenceRefs: listOf(conclusion.evidenceRefs),
    problems: listOf(conclusion.problems),
    options: listOf(conclusion.options),
    acIds: listOf(conclusion.acIds),
    risks: listOf(conclusion.risks),
    steps: listOf(conclusion.steps),
  }
  const base = baseOutcome ?? {}
  const outputDigest = createHash('sha256')
    .update(JSON.stringify([String(base.outputDigest ?? ''), conclusion.id, plan.id, Number(plan.revision ?? 0)]))
    .digest('hex')
  return {
    ready: true,
    outcome: {
      ...base,
      outputDigest,
      outputs: { ...(base.outputs ?? {}), collaborationHandoff: info },
      handoff: { info, artifactText: reportText },
    },
  }
}
