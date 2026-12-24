import {test} from 'node:test'
import assert from 'node:assert/strict'
import {coverageFor, blocker, incomplete, normalRows, stageDecision, stageBrief} from './business-uat.js'
import {safeUatRefs} from './uat-preflight.js'
import {canRequest} from './assistance.js'

const id='AC-AR-RCPT-014'
const permissions={accountRefs:['business:0001911','admin:admin'],allowedActions:['business-uat','prepare-samples']}
const plan=[{acId:id,action:'apply',purpose:'dedicated sample'}]
const proof={observed:'test observation',evidenceRefs:['proof.json'],result:'passed'}
const checks=['environment','account-scope','approval-role','dependencies','period','sample'].map(action=>({action,...proof}))
const preflight={phase:'preflight',rows:[{acId:id,checks}]}
const missing={...preflight,plan,rows:[{acId:id,checks:checks.map(c=>c.action==='sample'?{...c,result:'missing'}:c)}]}
test('eligible preflight is read-only, offers L1/L2 and skips unnecessary preparation',()=>{
  assert.equal(stageDecision('preflight',preflight,[id],permissions).next,'verify')
  assert.equal(stageDecision('preflight',{...preflight,plan},[id],permissions).block.kind,'sample')
  const node={taskRole:'local-uat',businessPhase:'preflight'}
  const repo={workflow:{execution:{assistance:{mode:'on-demand'}}}}
  assert.equal(canRequest(node,repo),true)
  assert.equal(canRequest({...node,businessPhase:'prepare'},repo),false)
  assert.match(stageBrief({node,goal:{id:'G'},contract:{acs:[{id}]}}),/只读预检/)
})
test('missing sample requires grant and exact plan; blocked dependency cannot pass',()=>{
  assert.equal(safeUatRefs({allowedActions:['prepare-samples']}),false)
  assert.equal(stageDecision('preflight',missing,[id],{...permissions,allowedActions:['business-uat']}).block.kind,'permission')
  assert.equal(stageDecision('preflight',missing,[id],permissions).next,'prepare')
  assert.equal(stageDecision('preflight',{...missing,plan:[]},[id],permissions).block.kind,'sample')
  for(const action of ['environment','account-scope','dependencies','period']) {
    const report={...preflight,rows:[{acId:id,checks:checks.map(c=>c.action===action?{...c,result:'blocked'}:c)}]}
    assert.ok(stageDecision('preflight',report,[id],permissions).block)
  }
  assert.equal(stageDecision('preflight',preflight,[id,'AC-X'],permissions).block.kind,'report')
})
test('prepared data must match scoped account, evidence, result and confirmed business reference',()=>{
  const sample={...proof,action:'apply',account:'admin',acId:id,ref:'43',ebsRef:'123',retention:'retain'}
  const prepare=patch=>stageDecision('prepare',{phase:'prepare',samples:[{...sample,...patch}]},[id],permissions,plan)
  assert.equal(prepare({}).next,'verify')
  for(const patch of [{account:'other'},{action:'wrong'},{result:'unknown'},{evidenceRefs:[]},{ref:''},{acId:'AC-X'}])
    assert.ok(prepare(patch).block)
})
test('normalize equivalent report forms without inferring a pass, require every condition',()=>{
  const [row]=normalRows({results:[{id,evidenceRef:'one.log'}]})
  assert.deepEqual(row.evidenceRefs,['one.log'])
  assert.equal(row.result,undefined)
  const ac={id:'AC-AR-RCPT-016',evidence:'单测'}
  const full=coverageFor(ac).map(action=>({...proof,action}))
  assert.deepEqual(incomplete(ac,{result:'passed',checks:full}),[])
  assert.deepEqual(incomplete(ac,{result:'passed',checks:full.filter(c=>c.action!=='non-creator-403')}),['non-creator-403'])
  assert.equal(blocker('defect').status,'waiting-human')
  assert.equal(blocker('unknown-code').kind,'unknown')
})
