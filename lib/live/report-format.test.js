import test from 'node:test'
import assert from 'node:assert/strict'
import { humanReportSummary, parseStructuredReport } from '../util.js'
import { writeHandoff } from './executor.js'
import { retireHeldTickets } from './workflow-run.js'
import { planHeldRepair } from '../../scripts/repair-held-tickets.mjs'

test('issue 04: structured reports are parsed and summarized without slicing the JSON object', () => {
  const report = JSON.stringify({
    scope: '把报表导出的金额列补上合计行',
    acIds: ['AC-1', 'AC-2'],
    detail: 'x'.repeat(600),
  })
  assert.ok(report.length > 300)
  assert.equal(parseStructuredReport(report)?.scope, '把报表导出的金额列补上合计行')
  assert.equal(parseStructuredReport('```json\n{"summary":"fenced summary"}\n```')?.summary, 'fenced summary')
  assert.equal(humanReportSummary(report), '把报表导出的金额列补上合计行')
  assert.match(humanReportSummary(JSON.stringify({ acIds: ['A', 'B'], flows: [1, 2, 3] })), /AC 2 条.*流程 3 步/)
  const run = { status: 'succeeded' }
  writeHandoff(run, { summary: report, nextAction: '补齐合计行单测' })
  assert.equal(run.handoff.summary, report, 'JSON summary is stored whole, not cut into invalid JSON')
  assert.equal(JSON.parse(run.handoff.summary).detail.length, 600)
  assert.equal(run.handoff.displaySummary, '把报表导出的金额列补上合计行')
  // Plain long text still clips for the one-line handoff summary.
  const plain = { status: 'succeeded' }
  writeHandoff(plain, { summary: `改了 validator ${'y'.repeat(500)}` })
  assert.ok(plain.handoff.summary.length <= 301)
  assert.match(plain.handoff.summary, /^改了 validator/)
})

test('issue 05: old workflow-held tickets retire to superseded without touching other goals or the current attempt', async () => {
  const tickets = {
    old: { id: 'old', status: 'workflow-held', workflow: { goalId: 'g1', nodeId: 'n1' } },
    current: { id: 'current', status: 'workflow-held', workflow: { goalId: 'g1', nodeId: 'n1' } },
    otherGoal: { id: 'otherGoal', status: 'workflow-held', workflow: { goalId: 'g2', nodeId: 'n1' } },
    otherNode: { id: 'otherNode', status: 'workflow-held', workflow: { goalId: 'g1', nodeId: 'n2' } },
  }
  const engine = {
    state: {
      tickets,
      async atomic(fn) {
        const doc = { tickets: structuredClone(engine.state.tickets) }
        await fn(doc)
        engine.state.tickets = doc.tickets
      },
    },
    log() {},
  }
  const ids = await retireHeldTickets(engine, 'g1', { nodeId: 'n1', excludeIds: ['current'], supersededBy: 'current', reason: 'superseded' })
  assert.deepEqual(ids, ['old'])
  assert.equal(engine.state.tickets.old.status, 'superseded')
  assert.equal(engine.state.tickets.old.supersededBy, 'current')
  assert.equal(engine.state.tickets.old.supersededReason, 'superseded')
  assert.equal(engine.state.tickets.current.status, 'workflow-held')
  assert.equal(engine.state.tickets.otherGoal.status, 'workflow-held')
  assert.equal(engine.state.tickets.otherNode.status, 'workflow-held')
  assert.deepEqual(planHeldRepair({
    a: { id: 'a', status: 'workflow-held', goalId: 'g1' },
    b: { id: 'b', status: 'workflow-held', workflow: { goalId: 'g1' } },
    c: { id: 'c', status: 'workflow-held', goalId: 'g2' },
    d: { id: 'd', status: 'running', goalId: 'g1' },
  }, ['g1']), ['a', 'b'])
})

test('issue 05: workflow-held tickets whose goalId lives on the ticket (not workflow) retire with the closed goal', async () => {
  const tickets = {
    old: { id: 'old', status: 'workflow-held', goalId: 'g1', workflow: { nodeId: 'n1' } },
    legacy: { id: 'legacy', status: 'workflow-held', workflow: { goalId: 'g1', nodeId: 'n1' } },
    current: { id: 'current', status: 'workflow-held', goalId: 'g1', workflow: { nodeId: 'n1' } },
    otherNode: { id: 'otherNode', status: 'workflow-held', goalId: 'g1', workflow: { nodeId: 'n2' } },
    otherGoal: { id: 'otherGoal', status: 'workflow-held', goalId: 'g2', workflow: { nodeId: 'n1' } },
    done: { id: 'done', status: 'closed', goalId: 'g1', workflow: { nodeId: 'n1' } },
  }
  const engine = {
    state: {
      tickets,
      async atomic(fn) {
        const doc = { tickets: structuredClone(engine.state.tickets) }
        await fn(doc)
        engine.state.tickets = doc.tickets
      },
    },
    log() {},
  }
  const ids = await retireHeldTickets(engine, 'g1', { nodeId: 'n1', excludeIds: ['current'], reason: 'goal-done' })
  assert.deepEqual(ids, ['old', 'legacy'])
  assert.equal(engine.state.tickets.old.status, 'superseded')
  assert.equal(engine.state.tickets.old.supersededReason, 'goal-done')
  assert.equal(engine.state.tickets.legacy.status, 'superseded')
  assert.equal(engine.state.tickets.current.status, 'workflow-held')
  assert.equal(engine.state.tickets.otherNode.status, 'workflow-held')
  assert.equal(engine.state.tickets.otherGoal.status, 'workflow-held')
  assert.equal(engine.state.tickets.done.status, 'closed')
})
