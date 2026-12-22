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
