import test from 'node:test'
import assert from 'node:assert/strict'
import { remainingScope } from './ml-ebs-intake.js'
import { launchOptions } from './ebs-profile.js'
import { safeUatRefs } from './uat-preflight.js'
import { asAcceptance } from './acceptance-only.js'

test('仅复用同版本、同来源、当前有效且无例外的单测及 UAT 证据', () => {
  const acIds = ['AC-A','AC-B','AC-C']
  const sourceTask = {taskId:'TASK-261125-00322', revision:'v1', digest:'a'.repeat(64),
    slices:[{id:'main',uc:'UC-A',acIds}]}
  const draft = {repo:'ml-ebs',sourceTask}
  const g = {...draft,id:'G-000001',state:'done'}
  const acs = asAcceptance({acs:acIds.map((id,i) => ({id, uc:'UC-A', digest:id, evidence:i?'UAT':'单测',
    evidenceRefs:['artifact'], validity:'current',state:'passed'}))}).acs
  assert.equal(acs[0].evidence,'单测')
  const view = {contract:{target:'dev',environment:'uat'},status:'completed',acs:acs.slice(0,2)}
  const plan = (target='dev') => remainingScope(draft,[g],()=>view,target)
  assert.deepEqual(plan(), {reused:['AC-A','AC-B'],scope:[{uc:'UC-A',acIds:['AC-C']}]})
  assert.deepEqual(plan('changed').reused,[])
  view.acs[1].excepted=true
  assert.deepEqual(plan().reused,['AC-A'])
  g.sourceTask={...sourceTask,revision:'v2'}
  assert.deepEqual(plan().reused,[])
  g.sourceTask=sourceTask
  view.acs=acs
  view.acs[1].excepted=false
  assert.throws(()=>plan(),/已无/)
})

test('业务 UAT 与历史只读及 CUX 授权相互隔离', () => {
  const grant={environment:'uat',enabled:true,acIds:['AC-AR-RCPT-006'],allowedActions:['business-uat']}
  assert.equal(safeUatRefs(grant),true)
  assert.equal(launchOptions(grant).managed,'business')
  assert.equal(launchOptions({...grant,environment:'prod'}).managed,'read')
  assert.equal(launchOptions({...grant,allowedActions:['cux-test-write']}).managed,'receipts')
  assert.equal(launchOptions({...grant,allowedActions:['read-only-verification']}).managed,'read')
})

test('失败恢复不可用一句通过代替对账和无重复证据', async () => {
  const { businessChecks, missingBusinessChecks } = await import('./ebs-profile.js')
  const id = 'AC-AR-RCPT-007'
  const checks = businessChecks(id).map(action => ({action,result:'passed',observed:'verified',evidenceRefs:['run.json']}))
  assert.deepEqual(missingBusinessChecks(id,checks),[])
  assert.deepEqual(missingBusinessChecks(id,checks.filter(c => c.action !== 'reconcile')),['reconcile'])
  checks.at(-1).evidenceRefs = []
  assert.deepEqual(missingBusinessChecks(id,checks),['no-duplicate'])
})
