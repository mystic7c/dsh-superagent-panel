import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CoordinationStore } from './coordination.js'
import { WorkflowStore } from './workflow-store.js'
import { activePoolOccupants, poolFull, poolLimitOf, poolStatus } from './concurrency.js'

test('P0 unified pool counts paired collaboration/workflow attempts once and keeps unknown holds', async t => {
  const root = await mkdtemp(join(tmpdir(), 'pool-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const coord = new CoordinationStore({ stateDir: root })
  await coord.load()
  const { id } = await coord.createCollaboration({ goalId: 'G-000001', title: '并发池',
    budget: { maxConcurrent: 2, maxRuns: 10 } })
  await coord.reserveRun(id, 'run-1', 'worker', 'I-1', { attemptId: 'action-1' })
  await coord.reserveRun(id, 'coord-1', 'coordinator', 'I-2')
  const workflow = new WorkflowStore({ stateDir: root, goalId: 'G-000001' })
  await workflow.load()
  await workflow.claim('pool-test')
  t.after(() => workflow.close())
  const at = new Date().toISOString()
  await workflow.atomic(state => {
    state.budget.reservations = [
      { id: 'action-1', nodeId: 'n1', kind: 'worker', state: 'reserved', tokens: 0, at },
      { id: `collaboration:${id}:coord-1`, nodeId: '', kind: 'coordinator', state: 'reserved', tokens: 0, at },
      { id: 'action-2', nodeId: 'n2', kind: 'worker', state: 'reserved', tokens: 0, at },
    ]
    state.budget.agentRuns = 3
    return state
  })
  const engine = { coordination: coord, goals: { workflowStores: new Map([['G-000001', workflow]]) } }
  assert.equal(poolLimitOf({ config: { executor: { maxConcurrent: 4 } }, collab: { budget: { maxConcurrent: 2 } } }), 2)
  assert.equal(poolLimitOf({ config: {}, collab: {} }), null)
  const status = poolStatus({ engine, goalId: 'G-000001', config: { executor: { maxConcurrent: 4 } },
    collab: coord.collaborationView(id) })
  assert.equal(status.limit, 2)
  assert.equal(status.active, 3, 'run-1, coord-1 and action-2; paired workflow attempts are not double counted')
  assert.equal(status.available, 0)
  assert.equal(poolFull(status), true)
  assert.deepEqual(activePoolOccupants({ engine, goalId: 'G-000001' }).map(item => item.id).sort(),
    ['action-2', 'coord-1', 'run-1'])

  // An unknown reservation still occupies its slot until explicitly reconciled.
  await coord.settleRun(id, 'coord-1', 'unknown')
  const held = poolStatus({ engine, goalId: 'G-000001', config: { executor: { maxConcurrent: 4 } } })
  assert.equal(held.active, 3)
  assert.equal(held.occupants.filter(item => item.id === 'coord-1').length, 1)

  // The run that already owns a workflow reservation does not block admission of itself.
  const own = poolStatus({ engine, goalId: 'G-000001', config: { executor: { maxConcurrent: 2 } },
    collab: coord.collaborationView(id), exclude: ['action-1'] })
  assert.equal(own.active, 2)
  assert.equal(poolFull(own), true, 'two other occupants already fill a limit of 2')
  const view = coord.collaborationView(id)
  const free = poolStatus({ engine, goalId: 'G-000001', config: { executor: { maxConcurrent: 4 } },
    collab: { ...view, budget: { ...view.budget, maxConcurrent: 4 } }, exclude: ['action-1'] })
  assert.equal(free.limit, 4)
  assert.equal(free.active, 2)
  assert.equal(poolFull(free), false)
})
