import test from 'node:test'
import assert from 'node:assert/strict'
import { taskCoverage } from './ml-ebs-intake.js'
const snapshot = { taskId: 'TASK-261125-00325', revision: 'v1', digest: 'a'.repeat(64),
  slices: [{ id: 'config', acIds: ['AC-IMPORT-015'] }, { id: 'menu', acIds: ['AC-IMPORT-016'] }] }
test('one selected UC cannot make the whole mlwork task ready', () => {
  const result = taskCoverage({ sourceTask: snapshot, scopedAcs: ['AC-IMPORT-015'] })
  assert.deepEqual(result.missingAcs, ['AC-IMPORT-016'])
  assert.ok(result.blockers.includes('scope-incomplete'))
  assert.equal(result.taskReady, false)
})
test('unknown source, excluded task, duplicate goal and upstream currentness park acceptance', () => {
  assert.ok(taskCoverage().blockers.includes('source-task-missing'))
  assert.ok(taskCoverage({ sourceTask: { ...snapshot, taskId: 'TASK-261125-00323' } }).blockers.includes('task-excluded'))
  const result = taskCoverage({ sourceTask: snapshot, scopedAcs: ['AC-IMPORT-015', 'AC-IMPORT-016'],
    existingGoals: [{ id: 'G-000001', sourceTask: snapshot, state: 'active' }] })
  assert.deepEqual(result.duplicateGoalIds, ['G-000001'])
  assert.ok(result.blockers.includes('source-currentness-unverified'))
})

test('cross-goal task checklist distinguishes current evidence, old versions, defects and exclusions', async () => {
  const { acceptanceChecklist } = await import('./ml-ebs-intake.js')
  const sourceTask = { ...snapshot, slices: snapshot.slices.map(s => ({ ...s, uc: 'UC-IMPORT' })) }
  const goals = sourceTask.slices.map((s, index) => ({ id: 'G-' + index, sourceTask, state: 'done', repo: 'ml-ebs',
    view: { status: 'completed', contract: { target: 'dev-a', environment: 'uat' },
      acs: [{ id: s.acIds[0], evidence: 'UAT', digest: 'abc', evidenceRefs: ['file'], state: 'passed', validity: 'current' }] } }))
  const read = () => acceptanceChecklist(goals[1], goals, g => g.view)
  assert.equal(read().readyForReview, true)
  assert.equal(read().taskReady, false)
  goals[0].view.contract.target = 'old'
  assert.equal(read().rows[0].state, 'reference')
  goals[0].view.contract.target = 'dev-a'
  goals[0].view.acs[0].state = 'failed'
  assert.equal(read().rows[0].state, 'defect')
  sourceTask.slices[0].excludedReason = 'later'
  assert.equal(read().rows[0].state, 'excluded')
  assert.equal(read().readyForReview, false)
})
