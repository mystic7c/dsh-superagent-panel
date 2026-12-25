import test from 'node:test'
import assert from 'node:assert/strict'
import { collaborationHandoffForNode } from './collab-handoff.js'

function acceptedCollab(overrides = {}) {
  const plan = {
    id: 'P-000001', revision: 1, status: 'adopted', tasks: [],
    ...(overrides.plan ?? {}),
  }
  const conclusion = {
    id: 'CN-000001', collaborationId: 'C-000001', planId: plan.id, planRevision: 1, status: 'accepted',
    summary: '已有结论', confirmed: [], counterEvidence: [], openQuestions: [], designChoices: [],
    impact: [], verification: [], nextSteps: [], evidenceRefs: [], deliverables: [],
    ...(overrides.conclusion ?? {}),
  }
  return {
    id: 'C-000001', goalId: 'G-000001', status: 'closed', parent: overrides.parent ?? { nodeId: 'investigate', taskRole: 'investigate' },
    currentPlanId: plan.id, currentPlanRevision: 1, lastConclusionId: conclusion.id,
    currentPlan: plan, plans: [plan], conclusions: [conclusion], events: [],
  }
}

const baseOutcome = { state: 'succeeded', outputDigest: 'base-digest', outputs: { report: 'ticket report' } }

test('P0 parent handoff uses the authoritative workflow node role, not the request parent.taskRole', async () => {
  // The collaboration request claims another role to skip investigation handoff requirements.
  const collab = acceptedCollab({ parent: { nodeId: 'investigate', taskRole: 'other' } })
  const engine = { coordination: { listViews: () => [collab] } }
  const result = await collaborationHandoffForNode({
    engine, goalId: 'G-000001', node: { id: 'investigate', taskRole: 'investigate' }, baseOutcome,
  })
  assert.ok(result, 'bound collaboration must produce a gate result')
  assert.equal(result.ready, false, 'missing problems/options must not pass because the request declared another role')
  assert.match(result.wait.reasonI18n.code, /^workflow\.collab-handoff-/)
})

test('P0 parent handoff blocks when the coordination ledger cannot be read', async () => {
  const throwing = {
    coordination: { listViews() { throw new Error('coordination ledger unreadable') } },
  }
  const blocked = await collaborationHandoffForNode({
    engine: throwing, goalId: 'G-000001', node: { id: 'investigate', taskRole: 'investigate' }, baseOutcome,
  })
  assert.ok(blocked, 'an unreadable ledger must not be treated as "no bound collaboration"')
  assert.equal(blocked.ready, false)
  assert.equal(blocked.wait.reasonI18n.code, 'workflow.collab-handoff-unreadable')

  const corrupt = {
    coordination: { readProblem: '协同台账不可读：bad json', listViews: () => [] },
  }
  const blockedCorrupt = await collaborationHandoffForNode({
    engine: corrupt, goalId: 'G-000001', node: { id: 'investigate', taskRole: 'investigate' }, baseOutcome,
  })
  assert.ok(blockedCorrupt)
  assert.equal(blockedCorrupt.ready, false)
  assert.equal(blockedCorrupt.wait.reasonI18n.code, 'workflow.collab-handoff-unreadable')
})

test('accepted assistance preserves the verifier binding to the frozen plan', async () => {
  const node = { id: 'plan-freeze', taskRole: 'plan-freeze' }
  const collab = acceptedCollab({ conclusion: { claims: [{ id: 'O1', kind: 'observation', target: 'G-000001', verifierRole: 'reviewer', text: 'checked' }] }, parent: { nodeId: node.id, taskRole: node.taskRole, helpKey: 'local' } })
  const engine = { coordination: { listViews: () => [collab], evaluateEvidence: input => ({
    ...input, outcome: 'passed', acs: [{ acId: 'task', state: 'passed', validity: 'current', evidenceRefs: ['ticket:1'] }],
  }) } }
  const result = await collaborationHandoffForNode({
    engine, goalId: collab.goalId, node,
    baseOutcome: { ...baseOutcome, outputs: { plan: { digest: baseOutcome.outputDigest } } },
  })
  assert.equal(result.ready, true, result.wait?.reason)
  assert.equal(result.outcome.outputDigest, baseOutcome.outputDigest)
  assert.equal(result.outcome.outputs.collaborationHandoff.conclusionId, collab.lastConclusionId)
})
