import test from 'node:test'
import assert from 'node:assert/strict'
import { remainingScope } from './task-intake.js'
import { incomplete } from './business-uat.js'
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


test('conditions are frozen per goal, independent of identifiers',()=>{
  const entry={id:'opaque',evidence:'UAT',conditions:[{id:'reconcile'},{id:'unique'}]}
  const checks=entry.conditions.map(({id:action})=>({action,result:'passed',observed:'verified',evidenceRefs:['run.json']}))
  assert.deepEqual(incomplete(entry,{result:'passed',checks}),[])
  checks.at(-1).evidenceRefs=[]
  assert.deepEqual(incomplete(entry,{result:'passed',checks}),['unique'])
})
