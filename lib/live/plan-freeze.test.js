import test from 'node:test'
import assert from 'node:assert/strict'
import { freezePlan } from './plan-freeze.js'
import { nodeOutcomeOf } from './workflow-run.js'

const context = { target: 'candidate-a', revision: 3,
  acs: [{ id: 'AC-1' }, { id: 'AC-2' }], allowedActions: ['read-only-verification'] }
const proposal = () => ({ target: 'candidate-a', checks: [
  { acId: 'AC-1', condition: 'business object is correct', method: 'browser', evidence: ['raw page'], sources: ['spec'] },
  { acId: 'AC-1', condition: 'same object survives refresh', method: 'API', evidence: ['response body'], sources: ['code'] },
  { acId: 'AC-2', condition: 'status is settled', method: 'CLI', evidence: ['object state'], sources: ['runtime'] },
], actions: [] })

test('Agent can propose multiple heterogeneous checks without a prefilled list; Host freezes full AC coverage', () => {
  const frozen = freezePlan(proposal(), context)
  assert.equal(frozen.checks.length, 3)
  assert.match(frozen.digest, /^[a-f0-9]{64}$/)
  assert.equal(freezePlan(proposal(), context).digest, frozen.digest)
  for (const changed of [{ target: 'other' }, { checks: proposal().checks.slice(0, 2) },
    { checks: [{ ...proposal().checks[0], acId: 'AC-X' }, ...proposal().checks.slice(1)] },
    { actions: [{ id: 'a', purpose: 'sample', resource: 'object', effect: 'write', recovery: 'restore' }] }])
    assert.throws(() => freezePlan({ ...proposal(), ...changed }, context))
  assert.notEqual(freezePlan(proposal(), { ...context, revision: 4 }).digest, frozen.digest)
})

test('workflow report only advances after Host validates the frozen plan', () => {
  const node = { id: 'plan-freeze', taskRole: 'plan-freeze', kind: 'bot', deliverable: 'report' }
  const ticket = { id: 't1', status: 'closed', links: { report: { text: '```json\n' + JSON.stringify(proposal()) + '\n```' } } }
  const contract = { target: context.target, revision: context.revision, acs: context.acs }
  assert.equal(nodeOutcomeOf({ node, ticket, contract }).state, 'succeeded')
  ticket.links.report.text = '```json\n' + JSON.stringify({ ...proposal(), checks: proposal().checks.slice(0, 2) }) + '\n```'
  assert.equal(nodeOutcomeOf({ node, ticket, contract }).state, 'failed')
})
