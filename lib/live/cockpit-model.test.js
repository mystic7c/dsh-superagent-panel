import test from 'node:test'
import assert from 'node:assert/strict'
import { goalTickets, goalMembers, memberHistory, memberTickets, matchesAcReceipt,
  dedupeConditionRows, dedupeEvidence, packageAcRows } from '../../client/src/cockpit-model.js'

test('UI-02: observations reconcile into one task with the current queue owner and state', () => {
  const goal = { id: 'G-1', participants: ['author', { bot: 'reviewer', role: 'review' }], issues: [
    { ticket: 'tkt_1', state: 'working', bot: 'author', acIds: ['AC-1'] },
    { ticket: 'tkt_1', state: 'failed', acIds: ['AC-2'] },
    { fingerprint: 'observation-without-ticket', state: 'open' },
  ], tickets: [{ id: 'tkt_2', state: 'queued', title: 'Still unassigned' }] }
  const queue = new Map([
    ['tkt_1', { goal: 'G-1', state: 'awaiting-answer', bot: 'reviewer', title: 'Current title' }],
    ['tkt_3', { goal: 'G-1', state: 'working', bot: 'other-backend' }],
    ['foreign', { goal: 'G-2', state: 'working', bot: 'stranger' }],
  ])
  const tickets = goalTickets(goal, queue)
  assert.deepEqual(tickets.map(row => row.id), ['tkt_1', 'tkt_2', 'tkt_3'])
  assert.equal(tickets[0].bot, 'reviewer')
  assert.equal(tickets[0].state, 'awaiting-answer')
  assert.equal(tickets[0].title, 'Current title')
  assert.deepEqual(tickets[0].acIds, ['AC-1', 'AC-2'])
  assert.deepEqual(goalMembers(goal, tickets), [
    { bot: 'author' }, { bot: 'reviewer', role: 'review' }, { bot: 'other-backend' },
  ])
  const memberGroups = [...goalMembers(goal, tickets).map(row => row.bot), '']
    .flatMap(bot => tickets.filter(ticket => (ticket.bot || '') === bot))
  assert.deepEqual(new Set(memberGroups.map(row => row.id)), new Set(tickets.map(row => row.id)))
  assert.equal(goal.issues[0].bot, 'author', 'read-only projection reconciliation')
})

test('UI-02: missing arrays and ticketless observations do not create phantom tasks or members', () => {
  assert.deepEqual(goalTickets({ issues: [{ fingerprint: 'only-an-issue' }] }), [])
  assert.deepEqual(goalMembers({}, []), [])
  assert.deepEqual(goalMembers({ participants: ['x', { bot: 'x' }, null] }, []), [{ bot: 'x' }])
})

test('UI-01: a recovered receipt must match the original goal, AC, revision, target, request and content', () => {
  const request = { goalId: 'G-1', acId: 'AC-1', requestId: 'request-1', expectedRevision: 2,
    expectedTarget: 'abc1234', result: 'passed' }
  const record = { id: 'record-1', kind: 'verification', goalId: 'G-1', acId: 'AC-1', attempt: 'req-request-1',
    contractRevision: 2, target: 'abc1234', result: 'passed', observed: 'checked it',
    by: { id: 'local-operator' }, at: '2026-12-13T00:00:00Z' }
  assert.equal(matchesAcReceipt(record, request, ' checked it '), true)
  for (const difference of [{ goalId: 'G-2' }, { acId: 'AC-2' }, { attempt: 'req-other' },
    { contractRevision: 3 }, { target: 'new' }, { result: 'failed' }, { observed: 'other reason' },
    { kind: 'exception' }, { id: '' }, { at: null }, { by: null }]) {
    assert.equal(matchesAcReceipt({ ...record, ...difference }, request, 'checked it'), false, JSON.stringify(difference))
  }
  const { goalId, ...ledgerRecord } = record
  assert.equal(matchesAcReceipt(ledgerRecord, request, 'checked it'), true, 'goal-scoped ledger endpoint supplies goal binding')
})


test('UI-02: member holding counts exclude completed history while keeping current blocked input', () => {
  const tickets = ['working', 'awaiting-answer', 'accepted', 'merged', 'deployed', 'closed', 'failed', 'stopped']
    .map(state => ({ id: state, bot: 'reviewer', state }))
  assert.deepEqual(memberTickets(tickets, 'reviewer').map(row => row.id), ['working', 'awaiting-answer'])
  assert.deepEqual(memberTickets(tickets, 'other'), [])
  assert.equal(tickets.length, 8, 'the board still retains the complete historical collection')
})

test('UC-FIX-STATE-04: workflow-held is a current hold and closed tickets stay as member history', () => {
  const tickets = ['working', 'workflow-held', 'closed', 'deployed'].map(state => ({ id: state, bot: 'reviewer', state }))
  assert.deepEqual(memberTickets(tickets, 'reviewer').map(row => row.id), ['working', 'workflow-held'])
  assert.deepEqual(memberHistory(tickets, 'reviewer').map(row => row.id), ['closed', 'deployed'])
  assert.deepEqual(memberHistory(tickets, 'other'), [])
})

test('UC-FIX-LEDGER-02: single-UC duplicate condition is merged for display only', () => {
  const rows = [
    { id: 'all_acs_verified', state: 'met', detail: '3/3 条通过',
      evidence: [{ type: '单测', acId: 'AC-1', label: 'AC-1' }] },
    { id: 'uc:ORDER', state: 'met', detail: '3/3 条通过',
      evidence: [{ type: '单测', acId: 'AC-1', label: 'AC-1' }, { type: 'UAT', acId: 'AC-2', label: 'AC-2' }] },
    { id: 'uat_deployed_ok', state: 'met', detail: '已部署', evidence: [] },
  ]
  const merged = dedupeConditionRows(rows)
  assert.deepEqual(merged.map(row => row.id), ['all_acs_verified', 'uat_deployed_ok'])
  assert.equal(merged[0].evidence.length, 2)
  assert.equal(rows.length, 3, 'projection rows are not mutated')
  const twoUc = [rows[0], rows[1], { ...rows[1], id: 'uc:USER' }]
  assert.equal(dedupeConditionRows(twoUc).length, 3, 'two UCs are not merged')
  const different = [rows[0], { ...rows[1], state: 'waiting', detail: '1/3 条通过' }]
  assert.equal(dedupeConditionRows(different).length, 2, 'different state or progress is not merged')
})

test('UC-FIX-LEDGER-03: package rows trace each AC once with backend labels and ticket dedupe', () => {
  const goal = {
    specs: { acs: [{ id: 'AC-1', title: '登录', type: '单测' }, { id: 'AC-2', title: '支付', type: 'UAT' }] },
    progress: { conditions: [
      { id: 'all_acs_verified', state: 'met', detail: '2/2 条通过', evidence: [
        { type: '单测', href: '/superagent#/cockpit', acId: 'AC-1', label: 'AC-1' },
        { type: 'UAT', href: '/superagent#/cockpit', acId: 'AC-2', label: 'AC-2' },
      ] },
      { id: 'uc:ORDER', state: 'met', detail: '2/2 条通过', evidence: [
        { type: '单测', href: '/superagent#/cockpit', acId: 'AC-1', label: 'AC-1' },
      ] },
    ] },
    acSources: [{ acId: 'AC-1', kind: 'ticket', ticket: 'tkt_1', result: 'passed' },
      { acId: 'AC-2', kind: 'manual', result: 'passed' }],
    acEvidence: [{ acId: 'AC-2', text: '人工核对支付页', at: '2026-12-16T00:00:00Z' }],
  }
  const rows = packageAcRows(goal)
  assert.deepEqual(rows.map(row => row.id), ['AC-1', 'AC-2'])
  assert.equal(rows[0].title, '登录')
  assert.equal(rows[0].state, 'met')
  assert.ok(rows[0].evidence.some(item => item.label === 'tkt_1' && item.ticket === 'tkt_1'))
  const ac2 = rows[1].evidence.filter(item => item.type === '人工')
  assert.equal(ac2.length, 1, 'manual evidence is deduped')
  assert.equal(ac2[0].label, '人工核对支付页')
  const deduped = dedupeEvidence([
    { acId: 'AC-1', type: '单测', ticket: 'tkt_1', label: 'a' },
    { acId: 'AC-1', type: '单测', ticket: 'tkt_1', label: 'b' },
    { acId: 'AC-1', type: '单测', ticket: 'tkt_2', label: 'c' },
  ])
  assert.equal(deduped.length, 2)
})
