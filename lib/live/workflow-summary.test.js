import { test } from 'node:test'
import assert from 'node:assert/strict'
import { executionSummary } from './workflow-summary.js'

test('execution summary keeps historical budgets, deployment and verification counts separate', () => {
  const goal = { id: 'G1' }
  const state = { goalId: 'G1', status: 'completed', outcome: 'passed', endpoint: 'deployed',
    budget: { tickets: 19, iterations: 4, limits: { tickets: 20, iterations: 4 } },
    recordRefs: [{ kind: 'verification' }, { kind: 'decision' }],
    nodes: [{ id: 'local-uat', status: 'succeeded', attempt: 3, outputs: { report: 'secret' } },
      { id: 'pr-ready', outputs: { pr: { number: 126 } } },
      { id: 'await-deploy', outputs: { deployment: { commit: 'abc', pipelineId: 12, deployJob: { id: 13 } } } }] }
  const result = executionSummary({ goal, state, budget: { effective: 8 },
    tickets: [{ goalId: 'G1', status: 'done' }, { goalId: 'G2', status: 'secret' }] })
  assert.equal(result.tickets.limit, 20)
  assert.equal(result.tickets.byStatus.done, 1)
  assert.equal(result.evidence.verificationRecords, 1)
  assert.deepEqual(result.delivery, { mr: 126, pipelineId: 12, deployJobId: 13, commit: 'abc' })
  assert.deepEqual(result.recoveries.repeatedNodes, ['local-uat'])
  assert.ok(!JSON.stringify(result).includes('secret'))
  assert.equal(executionSummary({ goal: { id: 'G2' }, state }), null)
})

test('waiting workflow identifies node even when goal is running', () => {
  const state = { goalId: 'G1', status: 'running', nodes: [{ id: 'local-uat', status: 'waiting-human',
    lastError: { code: 'blocked', message: 'secret' } }] }
  assert.deepEqual(executionSummary({ goal: { id: 'G1' }, state }).blockers, [{ nodeId: 'local-uat', code: 'blocked' }])
})
