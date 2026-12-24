import test from 'node:test'
import assert from 'node:assert/strict'
import {syncReadyTicket,tableEvidence} from './workflow-receipts.js'
import {executionFor} from './execution-profile.js'
import {testObserver} from './test-evidence.js'
import {authorize,assistanceSettings,advanceHelp} from './assistance.js'
import {cliInvocation} from './worker-cli.js'

const execution={profiles:{default:{backend:'claude'}},bindings:{}}
const repo={specs:{kind:'ac-table'},workflow:{execution}}
test('only agent nodes inherit execution profiles',()=>{
  for(const kind of ['program','human']) assert.equal(executionFor(repo,{kind}),null)
  assert.equal(executionFor(repo,{kind:'bot'}).backend,'claude')
})
test('pr-ready sync uses the exact MR receipt without granting merge or overwriting newer pipelines',async()=>{
  const receipt={endpoint:'pr-ready',pipelineId:8,sha:'abc',pr:{number:1,base:'dev',head:'abc',state:'opened'}}
  for(const [head,id,expected] of [['abc',8,'ci-passed'],['abc',9,'ci-pending'],['old',8,'ci-pending']]){
    const t={workflow:{stopAtMr:true},status:'ci-pending',links:{commit:'abc',pipeline:{id,status:'running'},
      mergeRequest:{iid:1,headSha:head,sha:'abc',targetBranch:'dev',state:'opened'}}}
    const state={atomic:f=>f({tickets:{a:t}})}
    await syncReadyTicket(state,'a',receipt)
    await syncReadyTicket(state,'a',receipt)
    assert.equal(t.status,expected)
    assert.equal(t.links.mergeRequest.state,'opened')
    assert.equal(t.links.pipeline.status,expected==='ci-passed'?'success':'running')
  }
})
test('low risk unit AC requires actual test success, exact candidate, independent evidence and full gates',()=>{
  const obs=testObserver(new Map([['demo.Test',[{acId:'AC-1',ref:'Test.java'}]],['页面',[{acId:'AC-2',ref:'test.js'}]]]))
  const data=Buffer.from('[INFO] Tests run: 2, Failures: 0, Errors: 0, Skipped: 0, Time elapsed: 0.1 -- in demo.Test\n✔ 页面 (1ms)\n')
  for(const n of data)obs.absorb(Buffer.from([n]))
  assert.equal(obs.passed().length,2)
  const target='a'.repeat(40)
  const args={repo,target,contract:{risk:'L',acs:[{id:'AC-1',evidence:'单测'},{id:'AC-2',evidence:'人工'}]},
    ticket:{runId:'r',id:'t'},run:{id:'r',ticketId:'t',candidate:{commit:target},gates:[{state:'passed',exitCode:0,passedTests:obs.passed()}]},
    review:{verdict:'pass',scenarios:['AC-1','AC-2'],evidenceRefs:[target],verification:['AC-1：测试通过','AC-2：测试通过']}}
  assert.deepEqual([...tableEvidence(args).ids],['AC-1'])
  assert.equal(tableEvidence({...args,target:'other'}),null)
  assert.equal(tableEvidence({...args,contract:{...args.contract,risk:'H'}}),null)
  args.run.gates[0].passedTests=[]
  assert.equal(tableEvidence(args),null)
})
test('assistance rejects privilege requests, inactive roles and expired scopes',async()=>{
  const cfg=assistanceSettings({mode:'specialist',roles:['expert']})
  const req={problem:'x',reason:'need',attempted:['read'],requiredRoles:['expert'],expectedOutput:'proof',
    requestedLevel:'L1',requestedCapabilities:['database.read'],blocking:true}
  assert.throws(()=>authorize(req,cfg,[],{}))
  req.requestedCapabilities=[]
  assert.throws(()=>authorize(req,cfg,[{id:'expert',status:'disabled',workType:'investigation'}],{}))
  const node={id:'p',status:'waiting-external',assistance:{request:{roles:['expert']},target:'',deadline:1}}
  await advanceHelp({goal:{autonomy:{enabled:true}},repo:{workflow:{execution:{assistance:cfg}}},
    store:{ensureLoaded:()=>({contract:{},nodes:[node]}),patchNode:(id,p)=>Object.assign(node,p)}})
  assert.equal(node.status,'waiting-human')
  assert.match(node.lastError.reason,/超时/)
  const args=cliInvocation('claude',{assistance:'specialist',task:'read'})
  assert.ok(args.includes('Read,Grep,Glob')&&!args.includes('bypassPermissions'))
})

test('test case markers bind to one named passing case, never a skipped case',async()=>{
  const {testMarkers}=await import('./test-evidence.js')
  const rows=testMarkers("// @ac AC-A\ntest('first',()=>{})\ntest('second', async () => {\n // @ac AC-B / AC-C\n})\ntest('third',()=>{})")
  assert.deepEqual(rows.map(x=>x.ids),[['AC-A'],['AC-B','AC-C'],[]])
  const obs=testObserver(new Map([['second',[{acId:'AC-B',ref:'b'}]]]))
  obs.absorb(Buffer.from('ok 2 - second # SKIP\nnot ok 3 - second\n'))
  assert.deepEqual(obs.passed(),[])
})
