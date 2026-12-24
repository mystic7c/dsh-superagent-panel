import test from 'node:test'
import assert from 'node:assert/strict'
import {recoveryPlan,syncValidation,reviewedPaths} from './acceptance-recovery.js'
import {evaluateAcs,localRunKey} from './verification.js'
import {workflowBrief} from './workflow-run.js'
import {safeUatRefs} from './uat-preflight.js'

function fixture() {
  const acs=['AC-A','AC-B'].map(id=>({id,digest:id,evidence:'UAT'}))
  const old={acs,methodDigest:'method',revision:1,target:'before',specDigest:'old',environment:'uat'}
  const run={trusted:true,ready:true,exitConfirmed:true,stoppedAt:'now',candidateCommit:'before',
    candidateTree:'tree',environment:'uat',instanceId:'i',pid:1,port:2345,acDigest:'old'}
  const records=acs.map(a=>({kind:'verification',acId:a.id,id:a.id,acDigest:a.digest,contractRevision:1,
    specDigest:'old',environment:'uat',target:'before',attempt:1,result:'passed',evidenceRefs:['e.log'],
    localRunKey:localRunKey({...run,acDigest:a.digest})}))
  const fresh={...old,revision:2,target:'after',specDigest:'next'}
  const review={retest:['AC-B'],reason:'check',operations:[{ref:'receipt-1',state:'confirmed'}]}
  return {old,fresh,run,records,review,paths:[],base:{commit:'after',tree:'tree'},inspect:()=>({ok:true})}
}
test('reuse rechecks original hash, artifact, spec and superseding verdict',()=>{
  const f=fixture(), recovery=recoveryPlan(f)
  assert.deepEqual(recovery.pending,['AC-B'])
  const contract={...f.fresh,recovery}
  const read=(options={})=>evaluateAcs({contract,records:f.records,target:'after',...options}).results[0].state
  assert.equal(read(),'passed')
  assert.equal(read({evidenceInspect:()=>({ok:false})}),'unverified')
  assert.equal(read({contract:{...contract,specDigest:'other'}}),'unverified')
  f.records[0].result='failed'
  assert.equal(read(),'unverified')
})
test('unconfirmed exit, unknown scope and invalid commit are refused',()=>{
  const f=fixture()
  assert.throws(()=>reviewedPaths('.', 'x','y'))
  assert.throws(()=>recoveryPlan({...f,run:{...f.run,exitConfirmed:false}}))
  assert.throws(()=>recoveryPlan({...f,review:{...f.review,retest:['AC-X']}}))
  const changed={...f.fresh,acs:f.fresh.acs.map(a=>({...a,digest:'changed'}))}
  assert.deepEqual(recoveryPlan({...f,fresh:changed}).pending,['AC-A','AC-B'])
})
test('recovery brief limits scope and read adapter denies writes',()=>{
  const f=fixture(),recovery=recoveryPlan(f)
  const goal={acceptanceOnly:true,uatPermissions:{enabled:true,allowedActions:['read-only-verification']}}
  const brief=workflowBrief({goal,node:{taskRole:'local-uat'},contract:{...f.fresh,recovery}})
  assert.match(brief,/AC-B/)
  assert.doesNotMatch(brief,/AC-A/)
  assert.equal(safeUatRefs({...goal.uatPermissions,allowedActions:['write']}),false)
})
test('import refresh idempotent, drift and partial results cannot sign off',()=>{
  const f=fixture(),node={taskRole:'local-uat',status:'waiting-human'}
  const state={contract:f.old,status:'active',nodes:[node]}
  const view={contract:f.old,outcome:'passed',acs:f.old.acs.map(a=>({...a,state:'passed',validity:'current',evidenceRefs:['x']}))}
  syncValidation(state,{...view,contract:{...f.old,specDrift:true}})
  syncValidation(state,{...view,acs:view.acs.slice(1)})
  assert.equal(node.status,'waiting-human')
  syncValidation(state,view);syncValidation(state,view)
  assert.equal(node.status,'succeeded')
})

test('prior goal credit requires reviewed parent target, matching source, definition and valid evidence',async()=>{
  const {acceptanceChecklist}=await import('./task-intake.js')
  const sourceTask={taskId:'TASK-261125-00322',revision:'v1',digest:'c'.repeat(64),slices:[{id:'one',uc:'UC-A',acIds:['AC-A']}]}
  const goal={id:'G-000002',repo:'ml-ebs',sourceTask}
  const prior={...goal,id:'G-000001',state:'done'}
  const ac={id:'AC-A',digest:'d',uc:'UC-A',evidence:'UAT',evidenceRefs:['receipt'],state:'passed',validity:'current'}
  const old={status:'completed',contract:{target:'old',environment:'uat',specDigest:'s'},acs:[ac]}
  const current={contract:{target:'new',environment:'uat',reviewedSource:{target:'old',specDigest:'s',acs:[{...ac}]}},acs:[]}
  const row=()=>acceptanceChecklist(goal,[goal,prior],g=>g===goal?current:old).rows[0]
  assert.equal(row().state,'passed')
  assert.equal(row().history[0].target,'old')
  ac.digest='different'
  assert.equal(row().state,'reference')
  ac.digest='d'
  ac.evidenceRefs=[]
  assert.equal(row().state,'blocked')
  current.acs=[{...ac,state:'blocked'}]
  assert.equal(row().state,'blocked')
})

test('unknown operations, environment drift or changed trees cannot inherit a pass',()=>{
  const f=fixture()
  for(const patch of [{paths:['any']},{base:{commit:'after',tree:'different'}},{fresh:{...f.fresh,environment:'different'}}])
    assert.throws(()=>recoveryPlan({...f,...patch}))
  f.review.operations[0].state='unknown'
  assert.deepEqual(recoveryPlan(f).pending,['AC-A','AC-B'])
})
