/**
 * Parent workflow node handoff for a collaboration bound via `collaboration.parent.nodeId`.
 *
 * A bound node never advances on its own member Ticket alone: it waits until the collaboration has an accepted
 * conclusion for the current plan, the conclusion covers every task's required outputs, and the role-specific report
 * fields needed by the parent node are present. The accepted package is then exposed as a durable handoff record.
 */
import { createHash } from 'node:crypto'
import { parentHandoffMissing, requiredOutputsMissing } from './coordination.js'

const textOf = value => (typeof value === 'string' ? value.trim() : '')
const listOf = value => (Array.isArray(value) ? value.filter(item => typeof item === 'string' && item.trim()).map(item => item.trim()) : [])

/** The newest collaboration bound to this workflow node in the goal, if any. */
export function boundCollaborationFor(engine, goalId, node) {
  const coord = engine?.coordination
  if (!coord || typeof coord.listViews !== 'function' || !goalId || !node?.id) return null
  let views
  try { views = coord.listViews(goalId) } catch { return null }
  return (Array.isArray(views) ? views : []).find(collab => collab?.parent?.nodeId === String(node.id)) ?? null
}

/** The accepted conclusion bound to the collaboration's current adopted plan. */
export function acceptedConclusionOf(collab) {
  if (!collab || collab.status !== 'closed') return null
  const plans = Array.isArray(collab.plans) ? collab.plans : []
  const current = collab.currentPlan ?? plans.find(plan => plan.id === collab.currentPlanId) ?? null
  if (!current) return null
  const conclusions = Array.isArray(collab.conclusions) ? collab.conclusions : []
  return conclusions.slice().reverse().find(item => item.status === 'accepted'
    && item.planId === current.id && item.planRevision === current.revision
    && (!collab.lastConclusionId || item.id === collab.lastConclusionId)) ?? null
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
  }
}

/**
 * @param {{ engine: any, goalId: string, node: any, baseOutcome?: any }} input
 * @returns {any}
 */
export function collaborationHandoffForNode({ engine, goalId, node, baseOutcome }) {
  const collab = boundCollaborationFor(engine, goalId, node)
  if (!collab) return null
  const conclusion = acceptedConclusionOf(collab)
  if (!conclusion) {
    return handoffWait('workflow.collab-handoff-pending',
      `协同 ${collab.id} 尚未收口：等待结论包验收后父节点 ${node.id} 才能继续`,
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
  const parent = { nodeId: String(node.id), taskRole: textOf(collab.parent?.taskRole) || textOf(node.taskRole) }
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
