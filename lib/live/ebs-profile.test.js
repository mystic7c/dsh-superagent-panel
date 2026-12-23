import test from 'node:test'
import assert from 'node:assert/strict'
import { fixedPlan, launchOptions } from './ebs-profile.js'

test('ml-ebs standard team has explicit dependencies and separate review and UAT', () => {
  const goal = { id: 'G-1', repo: 'ml-ebs', workflowRef: 'change', uatPermissions: { enabled: true } }
  const { tasks } = fixedPlan(goal)
  assert.deepEqual(tasks.map(t => t.taskRole), ['draft-requirements','design-solution','implement','review-code','local-uat'])
  assert.deepEqual(tasks.map(t => t.dependsOn), [[], ...tasks.slice(0,-1).map(t => [t.key])])
  assert.equal(new Set(tasks.slice(2).map(t => t.roleId)).size, 3)
  assert.equal(fixedPlan({ ...goal, repo: 'other' }), null)
  assert.equal(fixedPlan({ ...goal, uatPermissions: null }), null)
})

test('write mode requires authorized import scope', () => {
  assert.equal(launchOptions({ acIds:['AC-AR-RCPT-015'] }).check,'receipts')
  assert.equal(launchOptions({ acIds:['AC-IMPORT-016'] }).managed,'read')
  assert.equal(launchOptions({ allowedActions:['cux-test-write'] }).managed,'read')
  assert.equal(launchOptions({ enabled:true, acIds:['AC-IMPORT-016'],allowedActions:['cux-test-write'] }).managed,'import')
})
