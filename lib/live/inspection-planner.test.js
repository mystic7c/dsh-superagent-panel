import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,rm,writeFile,readFile,unlink} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {execFileSync} from 'node:child_process'
import {planningConfig,propose,validateProposal} from './inspection-planner.js'
import {archiveObservation,reconcileReport} from './inspection-evidence.js'
import {digest} from './inspection-agent.js'
import {reviewedPaths} from './acceptance-recovery.js'
import {GoalStore} from './goals.js'

const observations=Array.from({length:10},(_,i)=>({path:'/result/'+i,description:'check '+i,field:''}))
const changes=Array.from({length:5},(_,i)=>({path:'/resource/'+i,action:i<2?'enable':'select',value:'on',phase:i<2?'prepare':'execute'}))
const answer={checks:observations.map((_,index)=>({index,condition:'condition '+index,method:'GET',expected:'yes',evidence:['status','sha256'],sources:[0,1]})),actions:[0,1,2,3,4]}
const inputs={observations,changes,sources:['objective','spec']}
async function temp(t){
  const dir=await mkdtemp(join(tmpdir(),'planner-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  return dir
}

test('two actions cover five resources and ten observations without widening the grant',()=>{
  const result=validateProposal(answer,inputs)
  assert.equal(result.checks.length,10)
  assert.equal(result.changes.length,5)
  assert.equal(new Set(result.changes.map(c=>c.action)).size,2)
  for(const actions of [[-1],[5],[1,1],['1']])assert.throws(()=>validateProposal({...answer,actions},inputs))
  for(const patch of [{index:1},{method:'POST'},{path:'/extra'},{evidence:['status']},{sources:[2]},{expected:''}]){
    const bad=structuredClone(answer)
    Object.assign(bad.checks[0],patch)
    assert.throws(()=>validateProposal(bad,inputs))
  }
  assert.throws(()=>validateProposal({...answer,checks:answer.checks.slice(1)},inputs))
  assert.throws(()=>validateProposal(answer,{...inputs,changes:[]}))
  for(const source of [{git:'../secret'},{url:'http://invalid',sha256:digest('x')}]){
    assert.throws(()=>planningConfig({observations,sources:[source]}))
  }
})

test('sources are pinned, frozen plans never call inference on admission, changed inputs fail closed',async t=>{
  const root=await temp(t)
  const git=(...args)=>execFileSync('git',args,{cwd:root,encoding:'utf8'}).trim()
  git('init','-qb','any')
  await writeFile(join(root,'policy.md'),'test criteria')
  git('add','.')
  const commit=()=>{git('-c','user.name=test','-c','user.email=a@b','commit','-qm','example','--allow-empty');return git('rev-parse','HEAD')}
  const first=commit()
  let text='external reference'
  t.mock.method(globalThis,'fetch',async(url,opts)=>{
    assert.equal(opts.redirect,'error')
    return new Response(text)
  })
  const repo={repo:root,workflow:{execution:{changes,planning:{observations,sources:[{git:'policy.md'},{url:'https://example.invalid/material',sha256:digest(text)}]}}}}
  const draft={objective:'test',authorizeChanges:true}
  const response=structuredClone(answer)
  response.checks[0].sources.push(2)
  const plan=await propose(repo,draft,first,async prompt=>{
    assert.match(prompt,/test criteria/)
    assert.match(prompt,/external reference/)
    return {model:'test',answer:response}
  })
  draft.proposal=plan.proposal
  assert.deepEqual(await propose(repo,draft,first),plan)
  await assert.rejects(propose(repo,{...draft,objective:'new'},first))
  const second=commit()
  assert.deepEqual(reviewedPaths(root,first,second),[])
  await assert.rejects(propose(repo,draft,second))
  text='other'
  await assert.rejects(propose(repo,draft,first))
  await writeFile(join(root,'policy.md'),'different')
  git('add','.')
  assert.throws(()=>reviewedPaths(root,first,commit()))
})

test('rebuild damaged report from ten immutable originals, reject false pass, missing and foreign evidence',async t=>{
  const root=await temp(t)
  const goal={id:'G-000001',env:'uat',state:'done',doneWhen:[{id:'response',state:'met'}]}
  const binding={goal:goal.id,commit:'commit',instance:'instance',source:'material',environment:'uat',plan:'plan',method:'GET'}
  const proof=goal.inspection={restored:true,released:true,result:'passed',instance:'instance',plan:'plan',commit:'commit',manifest:[],proposal:{answer,binding:'material'}}
  const hash=digest('yes')
  const record={expected:hash,status:200,sha256:hash,passed:true,agent:{model:'test',turns:2,result:'passed',observed:hash}}
  for(let i=0;i<10;i++)proof.manifest.push(await archiveObservation(root,binding,i,{...record,node:i?'review-'+(i+1):'review'}))
  const report=join(root,'inspections',goal.id,'proof','report.json')
  await writeFile(report,'{')
  assert.equal((await reconcileReport(root,goal,proof)).observations.length,10)
  assert.equal(JSON.parse(await readFile(report)).result,'passed')
  for(const extra of [{instance:'another'},{commit:'another'},{plan:'another'}])
    await assert.rejects(reconcileReport(root,goal,{...proof,...extra}))
  const wrongMethod=await archiveObservation(root,binding,0,{...record,node:'review',channel:'browser'})
  await assert.rejects(reconcileReport(root,goal,{...proof,manifest:[wrongMethod,...proof.manifest.slice(1)]}))
  const fake=await archiveObservation(root,binding,0,{...record,node:'review',status:403})
  await assert.rejects(reconcileReport(root,goal,{...proof,manifest:[fake,...proof.manifest.slice(1)]}))
  const store=new GoalStore({stateDir:root})
  await store.load()
  await store.atomic(s=>s.goals.push(goal))
  const original=join(root,'inspections',goal.id,'proof',proof.manifest[3]+'.json')
  const bytes=await readFile(original)
  await assert.rejects(reconcileReport(root,goal,{...proof,reviewComplete:false}))
  await unlink(original)
  const restarted=new GoalStore({stateDir:root})
  await restarted.load()
  assert.equal(restarted.get(goal.id).state,'blocked')
  assert.equal((await restarted.reconcileInspection(goal.id)).state,'blocked')
  await writeFile(original,bytes)
  assert.equal((await restarted.reconcileInspection(goal.id)).state,'done')
})

test('denial observation requires an explicit forbidden response without payload',async()=>{
  const {forbiddenResponse}=await import('./inspection.js')
  for(const [body,ok] of [[{code:403,data:null},true],[{code:200},false],[{code:403,data:[1]},false],[{code:403,other:1},false]]){
    assert.equal(forbiddenResponse(Buffer.from(JSON.stringify(body))).toString(),String(ok))
  }
  assert.equal(forbiddenResponse(Buffer.from('html')).toString(),'false')
})
