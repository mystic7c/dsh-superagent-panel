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
  const sample={...proof,action:'apply',account:'admin',acId:id,ref:'43',externalRef:'123',retention:'retain'}
  const prepare=patch=>stageDecision('prepare',{phase:'prepare',samples:[{...sample,...patch}]},[id],permissions,plan)
  assert.equal(prepare({}).next,'verify')
  for(const patch of [{account:'other'},{action:'wrong'},{result:'unknown'},{evidenceRefs:[]},{ref:''},{acId:'AC-X'}])
    assert.ok(prepare(patch).block)
})
test('normalize equivalent report forms without inferring a pass, require every condition',()=>{
  const [row]=normalRows({results:[{id,evidenceRef:'one.log'}]})
  assert.deepEqual(row.evidenceRefs,['one.log'])
  assert.equal(row.result,undefined)
  const ac={id:'AC-EXAMPLE',conditions:[{id:'non-creator-403'},{id:'positive'}],evidence:'单测'}
  const full=coverageFor(ac).map(action=>({...proof,action}))
  assert.deepEqual(incomplete(ac,{result:'passed',checks:full}),[])
  assert.deepEqual(incomplete(ac,{result:'passed',checks:full.filter(c=>c.action!=='non-creator-403')}),['non-creator-403'])
  assert.equal(blocker('defect').status,'waiting-human')
  assert.equal(blocker('unknown-code').kind,'unknown')
})
test('one planned preparation accepts multiple bounded observations without extra actions',()=>{
  const one={...proof,action:'apply',account:'admin',acId:id,ref:'AP v1 (2→3→4)',externalRef:'not-posted',retention:'restore'}
  const many=samples=>stageDecision('prepare',{phase:'prepare',samples},[id],permissions,plan)
  assert.equal(many([one,{...one,ref:'UAT-12 (batch 36 / doc 63)'}]).next,'verify')
  for(const patch of [{},{action:'other',ref:'45'},{ref:'a\nb'},{ref:'<bad>'},{acId:'outside',ref:'46'}])
    assert.ok(many([one,{...one,...patch}]).block)
})

test('operator review checks stopped instance and digests, never repeats a preparation',async t=>{
  const {createHash,randomUUID}=await import('node:crypto')
  const {mkdtemp,mkdir,writeFile,rm}=await import('node:fs/promises')
  const {tmpdir}=await import('node:os')
  const {join}=await import('node:path')
  const {reconcilePreparation}=await import('./business-uat.js')
  const hash=value=>createHash('sha256').update(value).digest('hex')
  const stateDir=await mkdtemp(join(tmpdir(),'stage-review-'))
  t.after(()=>rm(stateDir,{recursive:true,force:true}))
  const dir=join(stateDir,'wf'),instanceId=randomUUID(),evidenceDir=join(dir,'uat-evidence',instanceId)
  await mkdir(evidenceDir,{recursive:true})
  await mkdir(join(dir,'artifacts'))
  const run={instanceId,evidenceDir,pid:1234,port:8080,ready:true,trusted:true,
    environment:'uat',candidateCommit:'target',candidateTree:'tree',acDigest:'spec'}
  const sample={...proof,action:'apply',account:'admin',acId:id,ref:'43',externalRef:'123',retention:'retain'}
  const report='\x60\x60\x60json\n'+JSON.stringify({phase:'prepare',samples:[sample]})+'\n\x60\x60\x60'
  const digest=hash(report),artifact='node-local-uat-3-'+digest.slice(0,12)+'.md'
  await writeFile(join(dir,'artifacts',artifact),report)
  await writeFile(join(evidenceDir,'proof.json'),'{}')
  const identity=join(dir,'local-uat.json')
  await writeFile(identity,JSON.stringify(run))
  const base={target:'target',revision:1}
  const goal={id:'G-1',repo:'ml-ebs',acceptanceOnly:true,acceptanceBase:{commit:'target',tree:'tree'},uatPermissions:permissions}
  const node={id:'local-uat',taskRole:'local-uat',status:'waiting-human',businessPhase:'prepare',ticketId:'ticket',
    businessHistory:[{...base,phase:'preflight',plan,evidence:[proof]},
      {...base,phase:'prepare',blocker:'unknown',artifact,instanceId,goalId:goal.id,ticketId:'ticket'}]}
  const start={id:'start-local-uat',taskRole:'start-local-uat',outputs:{localRun:run}}
  const state={status:'active',contract:{...base,environment:'uat',acs:[{id}]},nodes:[start,node]}
  const store={dir,ensureLoaded:()=>state,atomic:f=>f(state),applyNodePatch:(s,k,v)=>Object.assign(s.nodes.find(n=>n.id===k),v)}
  const hashes={'proof.json':hash('{}')}
  const options={action:'retry',actor:{id:'operator'},requestId:'review',expectedRevision:1,expectedTarget:'target',
    preparationReview:{ticketId:'ticket',digest,hashes}}
  const act=()=>reconcilePreparation({goal,node,store,stateDir,options})
  await assert.rejects(act,/实例/)
  await writeFile(identity,JSON.stringify({...run,stoppedAt:'now',exitConfirmed:true}))
  hashes['proof.json']=hash('wrong')
  await assert.rejects(act,/摘要/)
  hashes['proof.json']=hash('{}')
  await act()
  await act()
  assert.equal(node.businessHistory.length,3)
  assert.equal(node.businessPhase,'verify')
  assert.equal(node.ticketId,null)
  assert.equal(start.status,'pending')
})
