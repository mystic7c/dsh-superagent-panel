import test from 'node:test'
import assert from 'node:assert/strict'
import { assistanceSettings, canRequest, diagnosticRequest } from './assistance.js'

const repo = { workflow: { execution: { assistance: assistanceSettings({ mode: 'on-demand', roles: ['investigator'] }) } } }
const roles = [{ id: 'investigator', status: 'active', workType: 'investigation' }]

test('diagnosable Agent stages share one assistance policy and permit only one read-only diagnosis', () => {
  for (const taskRole of ['draft-requirements', 'design-solution', 'implement', 'review-code',
    'verify-readonly', 'local-uat', 'test', 're-verify']) {
    const node = { id: taskRole, kind: 'bot', taskRole }
    assert.equal(canRequest(node, repo), true, taskRole)
    const ticket = { id: 't1', status: 'failed', workflow: { allowHelp: true, deliverable: 'report' } }
    const run = { status: 'failed', exitConfirmed: true, stopReason: 'timeout' }
    assert.equal(diagnosticRequest(node, ticket, run, repo, roles)?.requestedLevel, 'L1')
    ticket.workflow.deliverable = 'change'
    assert.equal(diagnosticRequest(node, ticket, run, repo, roles), undefined)
    node.assistanceHistory = [{ answer: 'prior' }]
    assert.equal(canRequest(node, repo), false)
  }
  for (const node of [{ kind: 'program', taskRole: 'start-local-uat' },
    { kind: 'bot', taskRole: 'specialist' }, { kind: 'bot', taskRole: 'test', helpFor: { parent: 'test' } }])
    assert.equal(canRequest(node, repo), false)
  assert.equal(canRequest({ kind: 'bot', taskRole: 'test' },
    { workflow: { execution: { assistance: { ...repo.workflow.execution.assistance, mode: 'off' } } } }), false)
})
