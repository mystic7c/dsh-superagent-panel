import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,rm,mkdir,readdir} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createServer} from 'node:http'
import {changesOf,transaction,loadLedger} from './change-ledger.js'
import {inspectService,recoverInspection} from './inspection.js'
import {GoalStore} from './goals.js'

const config={phase:'prepare',path:'/config',value:'on'}
const selection={phase:'execute',path:'/choice',value:'one'}
async function fixture(t){
  const root=await mkdtemp(join(tmpdir(),'ledger-test-'))
  const data={'/config':{value:'off',tag:'"1"'},'/choice':{value:'none',tag:'"1"'}}
  const writes=[]
  const controls={}
  const server=createServer(async(req,res)=>{
    const row=data[req.url]
    if(!row)return res.end(req.url==='/version'?(controls.commit??'commit'):data['/config'].value)
    if(req.method==='PUT'){
      if(req.headers['if-match']!==row.tag||controls.reject){res.writeHead(412);return res.end()}
      const key=req.headers['idempotency-key']
      let body=''
      for await(const c of req)body+=c
      writes.push({key,body})
      Object.assign(row,{tag:JSON.stringify(String(writes.length+1)),value:body,key})
      if(controls.after)controls.after(row,body)
      if(controls.lost)return res.destroy()
    }
    res.setHeader('etag',row.tag)
    if(row.key)res.setHeader('idempotency-key',row.key)
    res.end(row.value)
  })
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  t.after(async()=>{server.close();await rm(root,{recursive:true,force:true})})
  const service={origin:'http://127.0.0.1:'+server.address().port,health:'/state',versionPath:'/version'}
  const goal={id:'G-000001',env:'uat',authorizeChanges:true,expectedBody:'on',inspection:{result:'running',plan:'digest'},activity:[]}
  const plan={digest:'digest',changes:[config,selection]}
  const run=(active=()=>true)=>inspectService({stateDir:root,goal,plan,service,candidate:{commit:'commit'},active})
  return {root,service,goal,data,writes,controls,run}
}
test('declaration rejects aliases, duplicate writes, missing retention basis and unbounded endpoints',()=>{
  for(const row of [{path:'//host'},{path:'/../write'},{phase:'x'},{retainReason:' '},{method:'POST'}])
    assert.throws(()=>changesOf([{...config,...row}]))
  assert.throws(()=>changesOf([config,config]))
})
test('lost write and undo replies use readback, one shared setting, reverse compensation',async t=>{
  const {run,writes,controls,root,goal}=await fixture(t)
  controls.lost=true
  const proof=await run()
  assert.equal(proof.result,'passed')
  assert.ok(proof.restored&&proof.released)
  assert.deepEqual(writes.map(x=>x.body),['on','one','none','off'])
  assert.equal(new Set(writes.map(x=>x.key)).size,4)
  assert.deepEqual(await readdir(join(root,'leases')),[])
  const book=await loadLedger(root,goal.id)
  assert.ok(book.rows.every(r=>r.state==='restored'&&r.uncertain&&r.undoUncertain))
})
test('cancellation after the first mutation prevents the second and still restores',async t=>{
  const {run,controls,writes}=await fixture(t)
  let active=true
  controls.after=()=>{active=false}
  const proof=await run(()=>active)
  assert.equal(proof.result,'blocked')
  assert.ok(proof.restored)
  assert.deepEqual(writes.map(x=>x.body),['on','off'])
})
test('concurrent writer is preserved even if its chosen value matches the desired value',async t=>{
  const {run,controls,data,writes}=await fixture(t)
  controls.after=(_,body)=>{if(body==='one')Object.assign(data['/config'],{tag:'"99"',key:'other'})}
  const proof=await run()
  assert.equal(proof.result,'passed')
  assert.equal(proof.restored,false)
  assert.equal(proof.changes[0].state,'conflict')
  assert.equal(data['/config'].key,'other')
  assert.deepEqual(writes.map(w=>w.body),['on','one','none'])
})
test('failed restoration stays unresolved, then recovery only compensates',async t=>{
  const {run,controls,goal,writes,root}=await fixture(t)
  controls.after=(_,body)=>{if(body==='one')controls.reject=true}
  goal.inspection=await run()
  assert.equal(goal.inspection.restored,false)
  assert.equal(goal.inspection.result,'passed')
  controls.reject=false
  assert.ok((await recoverInspection(root,goal)).restored)
  assert.deepEqual(writes.map(w=>w.body),['on','one','none','off'])
})
test('new GoalStore recovers a durable intent after commit without a receipt or a repeat',async t=>{
  const {service,root,goal,writes}=await fixture(t)
  const store=new GoalStore({stateDir:root})
  await store.load()
  await store.atomic(state=>{state.goals.push(goal)})
  // Terminate an isolated writer after PUT commits and before its readback can be saved.
  const child=spawn(process.execPath,['--input-type=module','-e',`
    import {saveLedger,transaction,transport} from '${new URL('./change-ledger.js',import.meta.url)}'
    import {acquireResources} from '${new URL('./inspection-agent.js',import.meta.url)}'
    const root=${JSON.stringify(root)}
    const book={goal:'G-000001',service:${JSON.stringify(service)},plan:'digest',nonce:'owner',
      keys:['environment:test'],commit:'commit',rows:[${JSON.stringify(config)}]}
    await acquireResources(root,book.keys,book.goal,book.nonce)
    const io=transport(book.service.origin,async()=>{})
    const tx=transaction(book,async(path,write)=>{
      const result=await io(path,write)
      if(write)process.exit(86)
      return result
    },()=>saveLedger(root,book))
    await tx.preflight()
    await tx.apply('prepare')
  `],{stdio:'inherit'})
  assert.equal(await new Promise(resolve=>child.once('exit',resolve)),86)
  assert.equal((await loadLedger(root,goal.id)).rows[0].state,'intent')
  for(let i=0;i<2;i++){
    const restarted=new GoalStore({stateDir:root})
    await restarted.load()
    const item=restarted.get(goal.id)
    assert.equal(item.state,'blocked')
    assert.ok(item.inspection.restored&&item.inspection.released)
    await assert.rejects(restarted.close(goal.id))
    await assert.rejects(restarted.resume(goal.id))
  }
  assert.deepEqual(writes.map(x=>x.body),['on','off'])
})
test('explicit retention is documented and never reversed',async()=>{
  const book={rows:changesOf([{...config,retainReason:'test record'}])}
  let current={value:'off',tag:'"1"'}
  const tx=transaction(book,async(_,write)=>write?(current={...write,tag:'"2"'}):current,async()=>{})
  await tx.preflight()
  await tx.apply('prepare')
  assert.ok(await tx.restore())
  assert.equal(book.rows[0].state,'retained')
  assert.equal(current.value,'on')
})

import {Engine} from './engine.js'
import {executionProfile} from './execution-profile.js'
import {execFileSync,spawn} from 'node:child_process'

test('Host binds preview, goal stop and immutable authorization to the same changes',async t=>{
  const {root,service,controls,writes}=await fixture(t)
  const repo=join(root,'repo')
  await mkdir(repo)
  const git=(...args)=>execFileSync('git',args,{cwd:repo,encoding:'utf8'}).trim()
  git('init','-qb','release/next')
  git('-c','user.name=test','-c','user.email=test@example.org','commit','--allow-empty','-qm','test')
  git('remote','add','origin',repo)
  controls.commit=git('rev-parse','HEAD')
  const execution=executionProfile({service,changes:[config,selection]})
  const settings={repos:[{id:'fixture',repo,baseBranch:'release/next',workflow:{enabled:true,execution}}]}
  const engine=new Engine({stateDir:join(root,'state'),log:()=>{}})
  await engine.load()
  t.after(()=>engine.stop())
  engine.readConfig=()=>({config:settings})
  const input={repo:'fixture',objective:'check shared configuration',env:'uat',expectedBody:'off'}
  const read=await engine.goalDraft(input)
  assert.ok(!read.plan.changes)
  assert.equal((await engine.openGoal({draft:read})).state,'done')
  assert.equal(writes.length,0)
  input.authorizeChanges=true
  input.expectedBody='on'
  const draft=await engine.goalDraft(input)
  assert.equal(draft.plan.changes.length,2)
  await assert.rejects(engine.openGoal({draft:{...draft,authorizeChanges:false}}))
  execution.changes[0].value='different'
  await assert.rejects(engine.openGoal({draft}))
  execution.changes[0].value='on'
  assert.equal(writes.length,0)
  const passed=await engine.openGoal({draft:await engine.goalDraft(input)})
  assert.equal(passed.state,'done',JSON.stringify(passed.inspection))
  assert.equal(writes.length,4)
  let stop
  controls.after=(_,value)=>{
    if(value==='on'){
      const goal=engine.goals.list().find(g=>g.inspection?.result==='running')
      stop=engine.goals.stop(goal.id)
    }
  }
  const stopped=await engine.openGoal({draft:await engine.goalDraft(input)})
  await stop
  assert.ok(stopped.stopped && stopped.inspection.restored)
  assert.deepEqual(writes.slice(4).map(w=>w.body),['on','off'])
})

test('existing shared settings stay untouched and pre-existing execution results do not count',async()=>{
  const book={rows:changesOf([selection,config])}
  const io=async path=>({value:path==='/config'?'on':'one',tag:'"1"'})
  const tx=transaction(book,io,async()=>{})
  await assert.rejects(tx.preflight(),/执行证据/)
  assert.equal(book.rows[0].state,'unchanged')
  assert.equal(await tx.restore(),true)
})
